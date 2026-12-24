// page-bridge.ts —— 页面侧「页面桥」：长轮询领服务端下发的页面命令 → 执行 → 回传结果。
//
// 为什么长轮询而不是 CDP / Playwright：页面本身就是最好的观察点（框架无关、任何浏览器都行），
// 也不要求浏览器开调试端口。协议（服务端 `createPageA11yBridge` 对应实现）：
//   GET  {endpoint}/poll?timeoutMs=…&caps=snapshot,guide,act&tabId=…&visible=0|1
//        → 200 {requestId, method, params} / 204（超时空手）
//   POST {endpoint}/reply             ← {requestId, result}（或 {requestId, error}）
//
// 命令（批 15：观察换 Sightline、执行换稳定锚 Locator；对应批 14 决策报告）：
//   · `a11y.snapshot` → Sightline `capture()` 的 a11y 大纲（Page / Title / Viewport + role/名称/状态 + [ref=eN]）
//   · `page.act`      → target 稳定寻址（agentId → role+name(+within) → text → ref；唯一性 + 可见性校验）
//                        或旧 `index`（兼容：act 前 updateTree 再按编号点）；scroll 仍按屏
//   · `page.guide`    → driver.js 高亮 + 气泡（guidePage）
//   · `cap.list` / `cap.call` → 页面 CapabilityRegistry（批 21）：列能力 / 调能力（需确认的能力先经 `requestConfirm`
//     在页面内弹确认 —— 非阻塞；没给 `requestConfirm` 才退回阻塞的 window.confirm 兜底）
//   · `page.eval`     → 页面内 JS 执行（批 5 / opt-in）：`evalEnabled` 才自报 eval 能力；先经 `requestConfirm`
//     在页面内确认，再在主世界以 async 函数体执行（结果 JSON + 字符预算，见 page-eval.ts）
//
// 用法：在页面顶层组件里 `usePageBridge({ endpoint: '/api/page' })`（只挂一次）。

import { useEffect, useMemo, useRef } from 'react';
// 只 import 类型：@page-agent/page-controller 在模块顶层读 window（SSR / node 测试 import 即报错），
// 真模块在 effect 里用动态 import 拿（usePageBridge 只在浏览器跑）。
import type { PageController } from '@page-agent/page-controller';
import { createSightline, type Sightline } from '@smidge/sightline';

import { createCapabilityRegistry, type CapabilityRegistry, type PageCapabilityDefinition } from './page-capabilities';
import { blockedByPageAssistant, avoidPageAssistantForAction } from './page-assistant-avoid';
import { evaluatePageInBrowser } from './page-eval';
import { guidePage } from './page-guide';
import { isDisabled, obstructionOf, resolvePageTarget, type PageTarget, type PageTargetStatus } from './page-target';

type PageControllerModule = typeof import('@page-agent/page-controller');

export interface PageBridgeOptions {
    /** 桥的基路径：`<endpoint>/poll` 与 `<endpoint>/reply` */
    endpoint: string;
    /** 长轮询单次等待（毫秒，缺省 10000） */
    pollTimeoutMs?: number;
    /** 关掉轮询（缺省 true；dev mock 模式没有服务端桥时用） */
    enabled?: boolean;
    /** 这个页面注册的业务能力（CapabilityRegistry；批 21）——传给服务端 cap.list / cap.call 用；数组要稳定引用 */
    capabilities?: readonly PageCapabilityDefinition[];
    /**
     * 开启页面内 JS 执行（opt-in 的 page.eval）：开的时候才在 poll 的 caps 里报 `eval` 能力。
     * 开关在页面助手标题栏「脚本」/ 头像辅助图标（localStorage）；每次执行前都会在页面内弹确认（非阻塞）。
     * 缺省 false（迁移屏 / 其它嵌入方不应暴露脚本执行）。
     */
    evalEnabled?: boolean;
    /**
     * 需确认的能力：在页面内弹确认（非阻塞；return true = 执行 / false = 取消 → denied）。
     * 用 ref 读最新值，换函数不会重起长轮询；不传则退回 window.confirm（阻塞系统框，仅兜底）。
     */
    requestConfirm?: (request: PageConfirmRequest) => boolean | Promise<boolean>;
    /**
     * 当前页面语义树快照（workbench 的 page → area → view → 业务节点；只读发现，不是执行入口）。
     * 传函数而不是值：每次页面命令到来时现取最新快照。
     */
    semanticSnapshot?: () => unknown;
}

/** 页面能力确认请求（给页面弹窗展示） */
export interface PageConfirmRequest {
    /** 能力名（如 `diy2.open-settings`） */
    name: string;
    /** 确认文案（注册表给的 prompt） */
    prompt: string;
    /** 调用输入（原样；页面可展示让用户核对） */
    input?: unknown;
}

/** 本标签页的桥 id（服务端靠它 + visible 选「前台可见页」领命令） */
function makeTabId(): string {
    return `tab-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function wait(ms: number): Promise<void> {
    return new Promise((resolve) => {
        setTimeout(resolve, ms);
    });
}

/** 助手自己的 UI 不进快照（Sightline 的 skip：按这棵子树整枝跳过） */
const ASSISTANT_SELECTOR = '[data-page-assistant-root]';

interface PageActReply {
    ok: boolean;
    /** 寻址结果（found / not-found / ambiguous / stale / not-actionable）；index 兼容路径不给 */
    status?: PageTargetStatus;
    message?: string;
    error?: string;
    /** 命中元素的一句描述（给模型核对） */
    matched?: string;
    /** ambiguous 时：几个候选 */
    ambiguousCount?: number;
}

/** 页面能力调用：需要确认的能力先在这个页面上弹确认框，用户点确定才重入执行（取消 → denied） */
async function callCapability(
    registry: CapabilityRegistry,
    params: Record<string, unknown>,
    askConfirm: (request: PageConfirmRequest) => boolean | Promise<boolean>,
) {
    const name = typeof params['name'] === 'string' ? params['name'] : '';
    if (name === '') return { status: 'error' as const, name, error: 'cap.call 缺 name' };
    const input = params['input'];
    const first = await registry.call(name, input);
    if (first.status !== 'confirm-required') return first;
    const prompt = first.prompt ?? `页面能力「${name}」要执行，确认吗？`;
    const request: PageConfirmRequest = { name, prompt, ...(input === undefined ? {} : { input }) };
    const confirmed = await askConfirm(request);
    if (!confirmed) return { status: 'denied' as const, name, error: '用户取消了确认，未执行' };
    return registry.call(name, input, { confirmed: true });
}

function matchedLabel(match: { agentId?: string; role?: string; name?: string } | undefined): string | undefined {
    if (match === undefined) return undefined;
    const parts = [
        match.role === undefined ? undefined : match.role,
        match.name === undefined ? undefined : `「${match.name}」`,
        match.agentId === undefined ? undefined : `(${match.agentId})`,
    ].filter((part): part is string => part !== undefined);
    return parts.length === 0 ? undefined : parts.join(' ');
}

interface ActContext {
    controller: () => Promise<PageController>;
    sightline: () => Sightline;
    actions: () => Promise<PageControllerModule>;
}

async function actOn(
    { controller, sightline, actions }: ActContext,
    params: Record<string, unknown>,
): Promise<PageActReply> {
    try {
        const action = params['action'];
        if (action === 'scroll') {
            const down = params['down'] !== false;
            const rawPages = typeof params['pages'] === 'number' ? params['pages'] : 1;
            const numPages = Math.min(Math.max(rawPages, 0.1), 50);
            // 不走 PageController.scroll：它开头 assertIndexed()，而页面桥用 Sightline 观察、从不 updateTree()
            // 建 DOM 索引 ⇒ 必报「DOM tree not indexed yet」。按屏滚动本来就不需要索引，直接调导出的 scrollVertically。
            const mod = await actions();
            const dy = numPages * window.innerHeight * (down ? 1 : -1);
            const message = await mod.scrollVertically(dy, null);
            return { ok: true, ...(message === '' ? {} : { message }) };
        }
        if (action !== 'click' && action !== 'input' && action !== 'select') {
            return { ok: false, error: `未知动作：${String(action)}` };
        }

        // ── 稳定锚寻址（批 15）：target 条件 → 现解析 → 校验唯一性 / 可见性 → 按元素执行 ──
        const rawTarget = params['target'];
        if (rawTarget !== null && typeof rawTarget === 'object') {
            const resolution = resolvePageTarget(rawTarget as PageTarget, {
                resolveRef: (ref) => sightline().resolve(ref),
            });
            if (resolution.status !== 'found' || resolution.element === undefined) {
                return {
                    ok: false,
                    status: resolution.status,
                    error: resolution.reason ?? '目标没解析出来',
                    ...(resolution.count === undefined ? {} : { ambiguousCount: resolution.count }),
                };
            }
            const element = resolution.element;
            // 遮挡 / 可操作性校验（u47）：浮窗 / 吸顶栏 / 模态遮罩盖住时拒执行，并说清被谁挡。
            // 页面助手自己的浮窗不挡路（批 8 / u30）：临时避让（透明 + 不接指针）再执行，执行完恢复。
            let restoreAvoid: (() => void) | undefined;
            try {
                if (blockedByPageAssistant(element)) {
                    restoreAvoid = await avoidPageAssistantForAction();
                }
                const obstructed = obstructionOf(element);
                if (obstructed !== undefined) {
                    return { ok: false, status: 'not-actionable', error: obstructed };
                }
                const mod = await actions();
                if (action === 'click') {
                    if (isDisabled(element)) {
                        return { ok: false, status: 'not-actionable', error: '目标不可操作（disabled）' };
                    }
                    await mod.clickElement(element);
                } else if (action === 'input') {
                    if (isDisabled(element)) {
                        return { ok: false, status: 'not-actionable', error: '目标不可操作（disabled）' };
                    }
                    await mod.inputTextElement(element, typeof params['text'] === 'string' ? params['text'] : '');
                } else {
                    if (element.tagName.toLowerCase() !== 'select') {
                        return { ok: false, status: 'not-actionable', error: '目标不是下拉框（select）' };
                    }
                    await mod.selectOptionElement(
                        element as HTMLSelectElement,
                        typeof params['option'] === 'string' ? params['option'] : '',
                    );
                }
                const matched = matchedLabel(resolution.match);
                return { ok: true, status: 'found', ...(matched === undefined ? {} : { matched }) };
            } finally {
                restoreAvoid?.();
            }
        }

        // ── 旧 index 兼容路径（快照编号）：act 前 updateTree 重排后按 index 点 ──
        const index = typeof params['index'] === 'number' ? params['index'] : undefined;
        if (index === undefined) {
            return { ok: false, error: `${action} 需要 target（agentId / role+name / text / ref）或 index` };
        }
        const pc = await controller();
        // 先刷新一次树：编号按文档顺序稳定；页面刚加载 / 刚变过时也能操作
        await pc.updateTree();
        const result =
            action === 'click'
                ? await pc.clickElement(index)
                : action === 'input'
                  ? await pc.inputText(index, typeof params['text'] === 'string' ? params['text'] : '')
                  : await pc.selectOption(index, typeof params['option'] === 'string' ? params['option'] : '');
        return result.success
            ? { ok: true, ...(result.message === '' ? {} : { message: result.message }) }
            : { ok: false, error: result.message };
    } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
}

/** 挂上页面桥（在浏览器里循环长轮询）；组件卸载时自动断开 */
export function usePageBridge(options: PageBridgeOptions): void {
    const {
        endpoint,
        pollTimeoutMs = 10_000,
        enabled = true,
        capabilities,
        evalEnabled = false,
        requestConfirm,
        semanticSnapshot,
    } = options;
    const tabId = useMemo(() => makeTabId(), []);
    const registry = useMemo(() => {
        const created = createCapabilityRegistry();
        for (const definition of capabilities ?? []) created.register(definition);
        return created;
    }, [capabilities]);
    // 确认回调走 ref：换函数（每次渲染新闭包）不重起长轮询
    const confirmRef = useRef(requestConfirm);
    useEffect(() => {
        confirmRef.current = requestConfirm;
    }, [requestConfirm]);
    const semanticRef = useRef(semanticSnapshot);
    useEffect(() => {
        semanticRef.current = semanticSnapshot;
    }, [semanticSnapshot]);
    useEffect(() => {
        if (!enabled) return undefined;
        const base = endpoint.replace(/\/+$/, '');
        const abort = new AbortController();
        let stopped = false;
        // 用户最近一次在这个标签页里真交互的时间（点击 / 按键 / 滚轮 / 视窗获得焦点）——
        // 随 poll 报成相对值 activeAgoMs；服务端在多个 tab 都报 focused 时用它选活跃页
        // （2026-12-24 生产 review：document.hasFocus() 实测不区分，只靠「谁最近 poll」会投错窗口）
        let lastActiveAt = Date.now();
        const touch = (): void => {
            lastActiveAt = Date.now();
        };
        document.addEventListener('pointerdown', touch, { capture: true, passive: true });
        document.addEventListener('keydown', touch, { capture: true, passive: true });
        document.addEventListener('wheel', touch, { capture: true, passive: true });
        window.addEventListener('focus', touch);
        document.addEventListener('visibilitychange', touch);
        let pageController: PageController | undefined;
        let sightline: Sightline | undefined;
        let pcModule: Promise<PageControllerModule> | undefined;
        const actions = (): Promise<PageControllerModule> => {
            if (pcModule === undefined) pcModule = import('@page-agent/page-controller');
            return pcModule;
        };
        const controller = async (): Promise<PageController> => {
            if (pageController === undefined) {
                const mod = await actions();
                pageController = new mod.PageController({});
            }
            return pageController;
        };
        const sight = (): Sightline => {
            if (sightline === undefined) {
                sightline = createSightline({
                    skip: ASSISTANT_SELECTOR,
                    refs: true,
                    viewport: true,
                    maxChars: 6000,
                });
            }
            return sightline;
        };

        /** 页面内确认（非阻塞）；没给 requestConfirm 才退回 window.confirm 兜底 */
        const askConfirm = (request: PageConfirmRequest): boolean | Promise<boolean> => {
            const handler = confirmRef.current;
            if (handler !== undefined) return handler(request);
            return (
                typeof window !== 'undefined' && typeof window.confirm === 'function' && window.confirm(request.prompt)
            );
        };

        /** 回包：失败（网络抖动 / 刷新那一瞬）重试一次；仍失败就放弃（服务端会超时并报「已送达没回包」） */
        const postReply = async (
            payload: { requestId: string; result?: unknown; error?: string },
            signal: AbortSignal,
        ): Promise<void> => {
            for (let attempt = 0; attempt < 2; attempt += 1) {
                try {
                    const response = await fetch(`${base}/reply`, {
                        method: 'POST',
                        headers: { 'content-type': 'application/json' },
                        body: JSON.stringify(payload),
                        signal,
                    });
                    if (response.ok || response.status === 404) return;
                } catch {
                    if (signal.aborted) return;
                }
                await wait(300);
            }
        };

        /**
         * 执行一条命令并回包。**不 `await` 在轮询循环里**（批 8 / u28）：
         * 长命令（page.eval / 需确认的能力会等用户点确认，最长 60s）在后台跑，轮询照常领下一条。
         */
        const handleCommand = async (
            requestId: string,
            method: string,
            params: Record<string, unknown>,
        ): Promise<void> => {
            let payload: { requestId: string; result?: unknown; error?: string };
            try {
                if (method === 'page.guide') {
                    const text = typeof params['text'] === 'string' ? params['text'] : undefined;
                    const note = typeof params['note'] === 'string' ? params['note'] : undefined;
                    const focus = typeof params['focus'] === 'number' ? params['focus'] : undefined;
                    const rawSteps = Array.isArray(params['steps']) ? params['steps'] : undefined;
                    const steps = rawSteps?.flatMap((item) => {
                        if (item === null || typeof item !== 'object') return [];
                        const rec = item as Record<string, unknown>;
                        const stepText = typeof rec['text'] === 'string' ? rec['text'] : '';
                        if (stepText === '') return [];
                        const stepNote = typeof rec['note'] === 'string' ? rec['note'] : undefined;
                        const stepBadge = typeof rec['badge'] === 'string' ? rec['badge'] : undefined;
                        return [
                            {
                                text: stepText,
                                ...(stepNote === undefined ? {} : { note: stepNote }),
                                ...(stepBadge === undefined ? {} : { badge: stepBadge }),
                            },
                        ];
                    });
                    payload = {
                        requestId,
                        result: guidePage({
                            ...(text === undefined ? {} : { text }),
                            ...(note === undefined ? {} : { note }),
                            ...(steps === undefined ? {} : { steps }),
                            ...(focus === undefined ? {} : { focus }),
                        }),
                    };
                } else if (method === 'page.act') {
                    payload = {
                        requestId,
                        result: await actOn({ controller, sightline: sight, actions }, params),
                    };
                } else if (method === 'a11y.snapshot') {
                    // Sightline 大纲（a11y 语义 + 预算 + 不读输入值）；capture 返回 null → 空串
                    payload = { requestId, result: sight().capture()?.text ?? '' };
                } else if (method === 'cap.list') {
                    payload = { requestId, result: registry.list() };
                } else if (method === 'cap.call') {
                    payload = { requestId, result: await callCapability(registry, params, askConfirm) };
                } else if (method === 'semantic.snapshot') {
                    payload = { requestId, result: semanticRef.current?.() ?? null };
                } else if (method === 'page.eval') {
                    const code = typeof params['code'] === 'string' ? params['code'] : '';
                    const requestedTimeout =
                        typeof params['timeoutMs'] === 'number' && Number.isFinite(params['timeoutMs'])
                            ? params['timeoutMs']
                            : 15_000;
                    const maxResultChars =
                        typeof params['maxResultChars'] === 'number' && Number.isFinite(params['maxResultChars'])
                            ? params['maxResultChars']
                            : 16_000;
                    payload = {
                        requestId,
                        result: await evaluatePageInBrowser(code, {
                            timeoutMs: requestedTimeout,
                            maxResultChars,
                            askConfirm,
                        }),
                    };
                } else {
                    payload = { requestId, error: `未知页面命令：${method}` };
                }
            } catch (error) {
                payload = { requestId, error: error instanceof Error ? error.message : String(error) };
            }
            await postReply(payload, abort.signal);
        };

        const loop = async (): Promise<void> => {
            while (!stopped) {
                // 每条 poll 一条独立 AbortController：可见性 / 焦点一变就 abort 当前 poll 立刻重发
                // （服务端按 tab 记状态；旧 poll 带着过期 visible 不放行是 2026-12-23 误报的根因，批 8 / u27）
                const pollAbort = new AbortController();
                const onOuterAbort = (): void => {
                    pollAbort.abort();
                };
                abort.signal.addEventListener('abort', onOuterAbort, { once: true });
                let kicked = false;
                const kick = (): void => {
                    kicked = true;
                    pollAbort.abort();
                };
                document.addEventListener('visibilitychange', kick);
                window.addEventListener('focus', kick);
                window.addEventListener('blur', kick);
                try {
                    // 自报能力 + 标签页身份 + 是否前台可见 / 有焦点 + 距最近一次用户交互多久
                    const visible = document.visibilityState === 'visible' ? '1' : '0';
                    const focused = typeof document.hasFocus === 'function' && document.hasFocus() ? '1' : '0';
                    const activeAgoMs = Math.max(0, Date.now() - lastActiveAt);
                    const response = await fetch(
                        `${base}/poll?timeoutMs=${String(pollTimeoutMs)}&caps=snapshot,guide,act,cap,semantic${evalEnabled ? ',eval' : ''}` +
                            `&tabId=${encodeURIComponent(tabId)}&visible=${visible}&focused=${focused}&activeAgoMs=${String(activeAgoMs)}`,
                        { signal: pollAbort.signal, cache: 'no-store' },
                    );
                    if (response.status === 204) continue;
                    if (!response.ok) {
                        await wait(500);
                        continue;
                    }
                    const body = (await response.json()) as {
                        requestId?: unknown;
                        method?: unknown;
                        params?: unknown;
                    };
                    if (typeof body.requestId !== 'string') continue;
                    const method = typeof body.method === 'string' ? body.method : 'a11y.snapshot';
                    const params =
                        body.params !== null && typeof body.params === 'object'
                            ? (body.params as Record<string, unknown>)
                            : {};
                    // 不 await：领到命令立刻继续轮询
                    void handleCommand(body.requestId, method, params);
                } catch {
                    if (stopped || abort.signal.aborted) return;
                    if (!kicked) await wait(500);
                } finally {
                    document.removeEventListener('visibilitychange', kick);
                    window.removeEventListener('focus', kick);
                    window.removeEventListener('blur', kick);
                    abort.signal.removeEventListener('abort', onOuterAbort);
                }
            }
        };
        void loop();
        return () => {
            stopped = true;
            abort.abort();
            document.removeEventListener('pointerdown', touch, { capture: true });
            document.removeEventListener('keydown', touch, { capture: true });
            document.removeEventListener('wheel', touch, { capture: true });
            window.removeEventListener('focus', touch);
            document.removeEventListener('visibilitychange', touch);
            pageController?.dispose();
        };
    }, [endpoint, pollTimeoutMs, tabId, enabled, evalEnabled, registry]);
}
