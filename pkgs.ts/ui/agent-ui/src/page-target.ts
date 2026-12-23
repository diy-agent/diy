// page-target.ts —— 页面上「稳定寻址」的一句话：Locator 是**条件**，不是元素。
//
// 背景（批 14 实验）：按快照编号 index 执行寻址，在列表重排 / 弹窗 / 异步插入时 3/6 次误点了
// 别的元素。编号是「读快照那一刻的临时引用」，不能当长期目标。这里按稳定度解析：
//
//   1. agentId  —— 应用声明的稳定锚（data-agent-id；动态列表用业务 id，如 item:B:edit）
//   2. role + name (+ within) —— 可访问角色 + 可访问名（WCAG 思路；within 限定语境）
//   3. text     —— 可见文字 / 可访问名（整词序列匹配，不做任意子串）
//   4. ref      —— 观察快照里的 [ref=eN]（Sightline RefRegistry；短命，元素重挂载即失效）
//
// 不做「多个候选取第一个」：0 个 → not-found；1 个 → found；多个 → ambiguous（拒绝执行）；
// 匹配到的元素已不可见（aria-hidden / inert / hidden / 被弹窗挡住）→ stale。
// 可访问名用 dom-accessibility-api（u48）：只对 role 对上的候选元素算，别对全页每个元素算 accname。
// 遮挡判定（u47）：act 前对目标做命中测试（elementFromPoint）—— 被悬浮助手浮窗 / sticky 顶栏 /
// 模态弹窗外的元素拒执行，说清挡它的是谁。

import { computeAccessibleName } from 'dom-accessibility-api';

export interface PageTarget {
    /** 应用声明的稳定锚：`[data-agent-id="…"]` */
    agentId?: string;
    /** 可访问角色（button / link / textbox / tab / listitem / …） */
    role?: string;
    /** 可访问名（aria-label / label / 可见文字；整词序列匹配） */
    name?: string;
    /** 仅按可见文字找（整词序列匹配） */
    text?: string;
    /** 限定语境：先解析它，再在它的子树里找（同一套条件） */
    within?: PageTarget;
    /** 观察引用：read_page 快照里的 `[ref=eN]`（短命；必须由页面桥传 resolveRef） */
    ref?: string;
}

export type PageTargetStatus = 'found' | 'not-found' | 'ambiguous' | 'stale' | 'not-actionable';

export interface PageTargetMatch {
    agentId?: string;
    role?: string;
    name?: string;
    ref?: string;
}

export interface PageTargetResolution {
    status: PageTargetStatus;
    element?: HTMLElement;
    match?: PageTargetMatch;
    /** ambiguous 时：找到几个候选 */
    count?: number;
    /** 一句话说清为什么（给工具回包 / 模型看） */
    reason?: string;
}

export interface ResolvePageTargetOptions {
    /** 在哪找（缺省 document.body / document） */
    root?: ParentNode;
    /** 观察引用解析器（页面桥传 `sightline.resolve`）；没传时 ref 走 not-found */
    resolveRef?: (ref: string) => Element | null;
}

/** 文本 → 词序列（去大小写与标点；与 astryx a11y-spec 的 spokenWords 同一口径） */
export function spokenWords(text: string): string[] {
    return text
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, ' ')
        .split(' ')
        .filter((word) => word !== '');
}

/** 两个文本是不是同一串词（顺序一致、整词匹配；不做任意子串） */
export function sameWords(left: string, right: string): boolean {
    const a = spokenWords(left);
    const b = spokenWords(right);
    return a.length === b.length && a.every((word, index) => word === b[index]);
}

function collapse(text: string): string {
    return text.replace(/\s+/g, ' ').trim();
}

const SKIP_TAGS = new Set(['script', 'style', 'noscript', 'template', 'svg', 'path', 'head']);

/** 隐式角色（够用即可；显式 role 属性优先） */
export function roleOf(element: Element): string | null {
    const explicit = element.getAttribute('role');
    if (explicit !== null && explicit.trim() !== '') return explicit.trim().split(/\s+/)[0] ?? null;
    const tag = element.tagName.toLowerCase();
    if (tag === 'button') return 'button';
    if (tag === 'a') return element.hasAttribute('href') ? 'link' : null;
    if (tag === 'input') {
        const type = (element.getAttribute('type') ?? 'text').toLowerCase();
        if (type === 'checkbox') return 'checkbox';
        if (type === 'radio') return 'radio';
        if (type === 'button' || type === 'submit' || type === 'reset') return 'button';
        if (type === 'hidden') return null;
        return 'textbox';
    }
    if (tag === 'select') return 'combobox';
    if (tag === 'textarea') return 'textbox';
    if (tag === 'li') return 'listitem';
    if (tag === 'ul' || tag === 'ol') return 'list';
    if (tag === 'nav') return 'navigation';
    if (tag === 'main') return 'main';
    if (tag === 'header') return 'banner';
    if (tag === 'footer') return 'contentinfo';
    if (tag === 'table') return 'table';
    if (tag === 'dialog') return 'dialog';
    if (/^h[1-6]$/.test(tag)) return 'heading';
    return null;
}

/** 元素自己的文字（去掉嵌套的按钮 / 链接 / 表单控件，容器名用） */
function ownTextOf(element: Element): string {
    const clone = element.cloneNode(true) as Element;
    for (const node of Array.from(clone.querySelectorAll('button, a, [role="button"], [role="link"], input, select, textarea'))) {
        node.remove();
    }
    return collapse(clone.textContent ?? '');
}

/** 可访问名：直接用 dom-accessibility-api 的 computeAccessibleName（WCAG accname；u48） */
export function accessibleNameOf(element: Element): string {
    try {
        const name = collapse(computeAccessibleName(element));
        if (name !== '') return name;
    } catch {
        // 库在异常 DOM（断开的节点 / 奇怪的自定义元素）上可能抛：当「没算出名字」
    }
    // accname 规范不含 placeholder；寻址上仍兜底认它（agent 常按输入框提示文字找人）。
    // 只在库算不出名字时才看，避免抢了真名。
    const tag = element.tagName.toLowerCase();
    if (tag === 'input' || tag === 'textarea') {
        const placeholder = collapse(element.getAttribute('placeholder') ?? '');
        if (placeholder !== '') return placeholder;
    }
    return '';
}

/** 现在看得见吗（aria-hidden / inert / hidden / 不算 display:none；真浏览器再看有没有布局矩形） */
export function isShown(element: Element): boolean {
    if (element.closest('[aria-hidden="true"], [inert], [hidden]') !== null) return false;
    const view = element.ownerDocument.defaultView;
    if (view !== null) {
        const style = view.getComputedStyle(element);
        if (style.display === 'none') return false;
        if (style.visibility === 'hidden' || style.visibility === 'collapse') return false;
    }
    if (typeof element.getClientRects === 'function' && element.getClientRects().length === 0) return false;
    return true;
}

/** 元素此刻不可操作（disabled / aria-disabled） */
export function isDisabled(element: Element): boolean {
    if (element.getAttribute('aria-disabled') === 'true') return true;
    if ('disabled' in element && (element as HTMLButtonElement).disabled === true) return true;
    return false;
}

/** 元素的一句描述（给「被谁挡住」的提示用） */
function describeElement(element: Element): string {
    const role = roleOf(element);
    const name = accessibleNameOf(element);
    if (role !== null && name !== '') return `${role}「${name}」`;
    if (role !== null) return role;
    const tag = element.tagName.toLowerCase();
    return name === '' ? tag : `${tag}「${name}」`;
}

/** 当前开着的模态弹窗（原生 dialog[open] / aria-modal="true"）；没有 = null */
function openModalOf(doc: Document): Element | null {
    return (
        doc.querySelector('dialog[open]') ??
        doc.querySelector('[role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"]')
    );
}

/** 命中测试的采样点（相对元素 bbox：中心 + 四角四分之一处） */
const HIT_SAMPLE_POINTS: ReadonlyArray<readonly [number, number]> = [
    [0.5, 0.5],
    [0.25, 0.25],
    [0.75, 0.25],
    [0.25, 0.75],
    [0.75, 0.75],
];

/**
 * 遮挡 / 可操作性拦截（批 21 / u47）：目标被别的元素盖住时返回一句原因，能操作时返回 undefined。
 *
 * 判据：
 *   ① 开着模态弹窗（dialog[open] / aria-modal）而目标不在弹窗里 → 拒（弹窗外的不可交互）；
 *   ② 对目标 bbox 的几个采样点做 `elementFromPoint`：任一点命中目标（或子元素）→ 可达；
 *      全部被别的元素接走 → 被挡住（页面助手浮窗 / sticky 顶栏 / 其他浮层）；
 *   ③ 拿不到度量（没布局 / happy-dom / 零尺寸）→ 不判（返回 undefined），不误拒。
 */
export function obstructionOf(element: Element): string | undefined {
    const doc = element.ownerDocument;
    const view = doc.defaultView;
    if (view === null) return undefined;

    const modal = openModalOf(doc);
    if (modal !== null && modal !== element && !modal.contains(element)) {
        return `当前有打开的弹窗（${describeElement(modal)}），目标在弹窗外不可操作 —— 先处理弹窗`;
    }

    if (typeof doc.elementFromPoint !== 'function') return undefined;
    const rect = element.getBoundingClientRect();
    const vw = view.innerWidth;
    const vh = view.innerHeight;
    if (!(rect.width > 0) || !(rect.height > 0) || !(vw > 0) || !(vh > 0)) return undefined;

    const samples: Array<[number, number]> = [];
    for (const [fx, fy] of HIT_SAMPLE_POINTS) {
        const x = rect.left + rect.width * fx;
        const y = rect.top + rect.height * fy;
        if (x >= 0 && y >= 0 && x < vw && y < vh) samples.push([x, y]);
    }
    if (samples.length === 0) return '目标不在视口内 —— 先滚动到可见再操作';

    let blocker: Element | null = null;
    let judged = false;
    for (const [x, y] of samples) {
        const hit = doc.elementFromPoint(x, y);
        if (hit === null) continue; // 这一点没测到（越界 / 环境不实现）—— 多看几个点
        judged = true;
        if (hit === element || element.contains(hit)) return undefined;
        if (blocker === null) blocker = hit;
    }
    if (!judged || blocker === null) return undefined;

    if (blocker.closest('[data-page-assistant-root]') !== null) {
        return '目标被页面助手浮窗挡住 —— 先把浮窗收起 / 拖开再操作';
    }
    let position = '';
    try {
        position = view.getComputedStyle(blocker).position;
    } catch {
        /* 拿不到样式：按普通遮挡说 */
    }
    if (position === 'sticky' || position === 'fixed') {
        return `目标被固定 / 吸顶元素（${describeElement(blocker)}）挡住 —— 先滚动让目标露出再操作`;
    }
    return `目标被其他元素（${describeElement(blocker)}）挡住，点不到 —— 先关掉浮层 / 滚动让目标露出`;
}

function matchOf(element: Element): PageTargetMatch {
    const agentId = element.getAttribute('data-agent-id');
    const role = roleOf(element);
    const name = accessibleNameOf(element);
    return {
        ...(agentId === null ? {} : { agentId }),
        ...(role === null ? {} : { role }),
        ...(name === '' ? {} : { name }),
    };
}

function visibleOnly(elements: Element[]): { visible: HTMLElement[]; hidden: number } {
    const visible: HTMLElement[] = [];
    let hidden = 0;
    for (const element of elements) {
        if (isShown(element)) visible.push(element as HTMLElement);
        else hidden += 1;
    }
    return { visible, hidden };
}

function settle(elements: Element[], label: string): PageTargetResolution {
    const { visible, hidden } = visibleOnly(elements);
    if (visible.length === 1) {
        const element = visible[0]!;
        return { status: 'found', element, match: matchOf(element) };
    }
    if (visible.length > 1) {
        return {
            status: 'ambiguous',
            count: visible.length,
            reason: `${label} 匹配到 ${String(visible.length)} 个可见元素，请加 within / agentId 缩小范围`,
        };
    }
    if (hidden > 0) {
        return { status: 'stale', reason: `${label} 匹配到的元素已不可见（隐藏 / aria-hidden / 弹窗后被挡）` };
    }
    return { status: 'not-found', reason: `${label} 没找到` };
}

function elementsIn(root: ParentNode): HTMLElement[] {
    const scope = root instanceof Document ? root.body ?? root.documentElement : root;
    if (scope === null) return [];
    const out: HTMLElement[] = [];
    if (scope instanceof Element && !SKIP_TAGS.has(scope.tagName.toLowerCase())) out.push(scope as HTMLElement);
    for (const element of Array.from(scope.querySelectorAll('*'))) {
        if (SKIP_TAGS.has(element.tagName.toLowerCase())) continue;
        out.push(element as HTMLElement);
    }
    return out;
}

function byAgentId(root: ParentNode, agentId: string): Element[] {
    return elementsIn(root).filter((element) => element.getAttribute('data-agent-id') === agentId);
}

function byRoleAndName(root: ParentNode, role: string | undefined, name: string | undefined): Element[] {
    const candidates: Element[] = [];
    for (const element of elementsIn(root)) {
        if (role !== undefined && roleOf(element) !== role) continue;
        if (name !== undefined && !sameWords(accessibleNameOf(element), name)) continue;
        candidates.push(element);
    }
    return candidates;
}

function byText(root: ParentNode, text: string): Element[] {
    const matching = elementsIn(root).filter((element) => sameWords(ownTextOf(element), text));
    // 只留最深的命中（祖先的 ownText 常包含同一段文字）
    return matching.filter(
        (element) => !matching.some((other) => other !== element && element.contains(other)),
    );
}

function describeLabel(target: PageTarget): string {
    if (target.agentId !== undefined) return `agentId「${target.agentId}」`;
    if (target.role !== undefined || target.name !== undefined) {
        return [target.role, target.name === undefined ? undefined : `「${target.name}」`].filter(Boolean).join(' ');
    }
    if (target.text !== undefined) return `文字「${target.text}」`;
    if (target.ref !== undefined) return `观察引用 ${target.ref}`;
    return '目标';
}

/**
 * 按条件解析目标（不抛错）：返回 found / not-found / ambiguous / stale。
 * 优先级：agentId → role/name(name) → text → ref；`within` 先递归解析当作用域。
 */
export function resolvePageTarget(
    target: PageTarget,
    options: ResolvePageTargetOptions = {},
): PageTargetResolution {
    const fallbackDoc = typeof document === 'undefined' ? null : document;
    const doc =
        options.root === undefined
            ? fallbackDoc
            : options.root instanceof Document
              ? options.root
              : options.root.ownerDocument ?? fallbackDoc;
    const baseRoot: ParentNode = options.root ?? doc ?? (fallbackDoc as Document);
    if (doc === null) return { status: 'not-found', reason: '没有可用的 document' };

    // 搜索范围：先解析 within（作用域条件）
    let scope: ParentNode = baseRoot;
    const within = target.within;
    if (within !== undefined) {
        if (within.within !== undefined) {
            return { status: 'not-found', reason: 'within 只支持一层（不要再嵌套 within）' };
        }
        const inner = resolvePageTarget(within, { root: baseRoot, ...(options.resolveRef === undefined ? {} : { resolveRef: options.resolveRef }) });
        if (inner.status !== 'found' || inner.element === undefined) {
            return {
                status: inner.status === 'ambiguous' ? 'ambiguous' : 'not-found',
                ...(inner.count === undefined ? {} : { count: inner.count }),
                reason: `within 作用域没解析出来：${inner.reason ?? inner.status}`,
            };
        }
        scope = inner.element;
    }

    const label = describeLabel(target);

    if (target.agentId !== undefined) {
        return settle(byAgentId(scope, target.agentId), label);
    }
    if (target.role !== undefined || target.name !== undefined) {
        return settle(byRoleAndName(scope, target.role, target.name), label);
    }
    if (target.text !== undefined) {
        return settle(byText(scope, target.text), label);
    }
    if (target.ref !== undefined) {
        if (options.resolveRef === undefined) {
            return { status: 'not-found', reason: '这个页面桥没接观察引用解析（ref 不可用，请用 agentId / role+name）' };
        }
        const element = options.resolveRef(target.ref);
        if (element === null || !element.isConnected) {
            return { status: 'stale', reason: `观察引用 ${target.ref} 已失效（元素已卸载），请重新 read_page` };
        }
        if (!isShown(element)) {
            return { status: 'stale', reason: `观察引用 ${target.ref} 指向的元素现在不可见` };
        }
        return { status: 'found', element: element as HTMLElement, match: { ...matchOf(element), ref: target.ref } };
    }
    return { status: 'not-found', reason: '目标是空的：给 agentId / role+name / text / ref 之一' };
}
