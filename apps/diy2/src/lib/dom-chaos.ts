// dom-chaos.ts —— DOM 干扰的**混沌注入案例**（dev 故障注入面板的新分类 `dom`）。
//
// 与服务端那两个混沌源（network = 模型 fetch / context = 上下文缓存）并列，走同一块
// 「故障注入」悬浮面板；剧本行以 `dom:` 开头，由面板分流到浏览器本地执行（不进 RPC）。
//
// 每个案例都走**真实链路**：先在页面里做出对应的 DOM 篡改（真实痕迹），再抛出同款
// removeChild NotFoundError 交给 `reportDomIncident`（判定 → 分级 → 归因提示 / 遥测），
// 用来验证：
//   · translate / extension 能取证到痕迹并归因外部干扰；
//   · 单次 = 非障碍角标；窗口内重复 = 障碍 banner；
//   · 无痕迹 = 未知：只走 OTel/指标，不提示用户；
//   · 同类去重 / 全局单条 banner（多注入几类也只显示一条）。
//
// 面板 2026-12-21 起 prod 也渲染（不再按 import.meta.env.DEV 门控）；关掉（off）会还原篡改。

import type {
    ChaosApplyResult,
    ChaosLocalSource,
    ChaosPreset,
    ChaosState,
} from '@diy-agent/entity-chat';

import { reportDomIncident } from './dom-incidents';

const FAULTS = ['dom:translate', 'dom:translate-quiet', 'dom:extension', 'dom:unknown'] as const;
type DomFault = (typeof FAULTS)[number];

/** 面板预设（分类 `dom` = DOM / 外部干扰；不限定视图 = 所有页面可用） */
export const DOM_CHAOS_PRESETS: readonly ChaosPreset[] = [
    {
        category: 'dom',
        id: 'dom-translate-blocking',
        label: '浏览器翻译改写（确认 + 障碍）',
        faults: ['dom:translate'],
        note: '模拟 Chrome 翻译：html.translated-ltr + <font> 包住文本 + 2 次 removeChild → 确认外部干扰、障碍性 → 顶部归因 banner（「不是 diy2 的问题」）',
    },
    {
        category: 'dom',
        id: 'dom-translate-quiet',
        label: '浏览器翻译改写（非障碍）',
        faults: ['dom:translate-quiet'],
        note: '单次翻译痕迹 + 1 次 removeChild（自愈）→ 非障碍：不弹 banner，只出现左下角「检测到外部干扰 ×N」角标',
    },
    {
        category: 'dom',
        id: 'dom-extension-blocking',
        label: '第三方扩展改写（确认 + 障碍）',
        faults: ['dom:extension'],
        note: '模拟扩展：插入无 React fiber 的外来 wrapper + data-gramm 标记 + 2 次 removeChild → 确认扩展、障碍性 → 归因 banner（source=extension）',
    },
    {
        category: 'dom',
        id: 'dom-unknown-mismatch',
        label: '无痕迹 DOM mismatch（未知来源）',
        faults: ['dom:unknown'],
        note: '只抛 removeChild、没有任何翻译/扩展痕迹 → 不提示用户；只进 OTel 日志 + /metrics（attribution=unknown，归 app 问题排查）',
    },
];

function errorOf(): Error {
    const error = new Error(
        "Failed to execute 'removeChild' on 'Node': The node to be removed is not a child of this node.",
    );
    error.name = 'NotFoundError';
    return error;
}

function reactManaged(node: Node): boolean {
    for (const key of Object.keys(node)) {
        if (key.startsWith('__reactFiber$') || key.startsWith('__reactProps$')) return true;
    }
    return false;
}

interface TamperHandle {
    readonly wrappers: HTMLElement[];
    readonly markers: HTMLElement[];
    readonly addedClasses: string[];
}

function newHandle(): TamperHandle {
    return { wrappers: [], markers: [], addedClasses: [] };
}

function wrapText(target: 'font' | 'span'): HTMLElement | undefined {
    if (typeof document === 'undefined') return undefined;
    const root = document.getElementById('root');
    if (root === null) return undefined;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let fallback: Text | undefined;
    let picked: Text | undefined;
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
        const text = node as Text;
        const parent = text.parentElement;
        if (parent === null) continue;
        if (parent.closest('script,style,[contenteditable="true"],[data-chaos-dock]') !== null) continue;
        if ((text.textContent ?? '').trim().length < 2) continue;
        if (fallback === undefined) fallback = text;
        if (reactManaged(parent)) {
            picked = text;
            break;
        }
    }
    const chosen = picked ?? fallback;
    if (chosen === undefined) return undefined;
    const wrapper = document.createElement(target);
    wrapper.setAttribute('data-chaos-wrapper', target === 'font' ? 'translate' : 'extension');
    try {
        const range = document.createRange();
        range.selectNodeContents(chosen);
        range.surroundContents(wrapper);
        return wrapper;
    } catch {
        // 选区跨节点 / 环境不支持：退回直接把文本节点包起来
        const parent = chosen.parentNode;
        if (parent === null) return undefined;
        parent.replaceChild(wrapper, chosen);
        wrapper.appendChild(chosen);
        return wrapper;
    }
}

function cleanupTamper(handle: TamperHandle): void {
    if (typeof document === 'undefined') return;
    for (const wrapper of handle.wrappers) {
        const parent = wrapper.parentNode;
        if (parent === null) continue;
        while (wrapper.firstChild !== null) parent.insertBefore(wrapper.firstChild, wrapper);
        parent.removeChild(wrapper);
    }
    for (const marker of handle.markers) marker.remove();
    const html = document.documentElement;
    for (const cls of handle.addedClasses) html?.classList.remove(cls);
}

let activeLines: DomFault[] = [];
let handle: TamperHandle = newHandle();
let hits = 0;
let last: ChaosState['last'];

function descriptionOf(line: DomFault): string {
    if (line === 'dom:translate') return '翻译改写 + 2 次 mismatch（障碍 banner）';
    if (line === 'dom:translate-quiet') return '翻译改写 + 1 次 mismatch（非障碍角标）';
    if (line === 'dom:extension') return '扩展改写 + 2 次 mismatch（障碍 banner）';
    return '无痕迹 mismatch（未知：只记 OTel / 指标）';
}

function runFault(line: DomFault): void {
    if (line === 'dom:translate' || line === 'dom:translate-quiet') {
        const html = document.documentElement;
        if (html !== null && !html.classList.contains('translated-ltr')) {
            html.classList.add('translated-ltr');
            handle.addedClasses.push('translated-ltr');
        }
        const wrapper = wrapText('font');
        if (wrapper !== undefined) handle.wrappers.push(wrapper);
        reportDomIncident({ error: errorOf(), componentStack: 'chaos(doms:translate)' });
        if (line === 'dom:translate') {
            reportDomIncident({ error: errorOf(), componentStack: 'chaos(doms:translate)' });
        }
        return;
    }
    if (line === 'dom:extension') {
        const wrapper = wrapText('span');
        if (wrapper !== undefined) handle.wrappers.push(wrapper);
        if (typeof document !== 'undefined') {
            const marker = document.createElement('div');
            marker.setAttribute('data-gramm', 'false');
            marker.setAttribute('data-chaos-extension', 'true');
            marker.hidden = true;
            document.body.appendChild(marker);
            handle.markers.push(marker);
        }
        reportDomIncident({ error: errorOf(), componentStack: 'chaos(doms:extension)' });
        reportDomIncident({ error: errorOf(), componentStack: 'chaos(doms:extension)' });
        return;
    }
    // dom:unknown：不改 DOM，只抛两次（窗口内重复也不提示用户）
    reportDomIncident({ error: errorOf(), componentStack: 'chaos(doms:unknown)' });
    reportDomIncident({ error: errorOf(), componentStack: 'chaos(doms:unknown)' });
}

function stateOf(): ChaosState {
    return {
        enabled: activeLines.length > 0,
        cites: [...activeLines],
        description: activeLines.map((line) => descriptionOf(line)),
        hits,
        ...(last === undefined ? {} : { last }),
    };
}

export const domChaos: ChaosLocalSource = {
    presets: DOM_CHAOS_PRESETS,
    async state(): Promise<ChaosState> {
        return stateOf();
    },
    async apply(faults: readonly string[]): Promise<ChaosApplyResult> {
        const rejected: string[] = [];
        const accepted: DomFault[] = [];
        for (const raw of faults) {
            const line = raw.trim();
            if (line === '') continue;
            if ((FAULTS as readonly string[]).includes(line)) accepted.push(line as DomFault);
            else rejected.push(line);
        }
        cleanupTamper(handle);
        handle = newHandle();
        activeLines = accepted;
        hits = 0;
        last = undefined;
        for (const line of accepted) {
            runFault(line);
            hits += 1;
            last = { at: Date.now(), fault: line, path: 'dom' };
        }
        return { state: stateOf(), rejected };
    },
    async off(): Promise<ChaosState> {
        cleanupTamper(handle);
        handle = newHandle();
        activeLines = [];
        hits = 0;
        last = undefined;
        return stateOf();
    },
};

/** 单测用：清状态（不触碰模块级 incident center） */
export function resetDomChaosForTest(): void {
    cleanupTamper(handle);
    handle = newHandle();
    activeLines = [];
    hits = 0;
    last = undefined;
}
