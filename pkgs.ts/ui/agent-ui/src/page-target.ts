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

/** 可访问名（实用近似）：aria-labelledby → aria-label → <label> / wrap label → placeholder / title → 文字 */
export function accessibleNameOf(element: Element): string {
    const doc = element.ownerDocument;
    const labelledBy = element.getAttribute('aria-labelledby');
    if (labelledBy !== null && labelledBy.trim() !== '') {
        const text = labelledBy
            .trim()
            .split(/\s+/)
            .map((id) => doc.getElementById(id)?.textContent ?? '')
            .join(' ');
        const collapsed = collapse(text);
        if (collapsed !== '') return collapsed;
    }
    const ariaLabel = element.getAttribute('aria-label');
    if (ariaLabel !== null && collapse(ariaLabel) !== '') return collapse(ariaLabel);
    const tag = element.tagName.toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select') {
        const id = element.getAttribute('id');
        if (id !== null && id !== '') {
            const label = Array.from(doc.querySelectorAll('label')).find((item) => item.getAttribute('for') === id);
            const text = collapse(label?.textContent ?? '');
            if (text !== '') return text;
        }
        const wrapping = element.closest('label');
        const wrapText = collapse(wrapping?.textContent ?? '');
        if (wrapText !== '') return wrapText;
        const hint = element.getAttribute('placeholder') ?? element.getAttribute('title');
        if (hint !== null && collapse(hint) !== '') return collapse(hint);
        return '';
    }
    if (tag === 'img') {
        const alt = element.getAttribute('alt');
        if (alt !== null) return collapse(alt);
    }
    const role = roleOf(element);
    if (role === 'listitem' || role === 'region' || role === 'heading' || role === 'list' || role === 'dialog') {
        return ownTextOf(element);
    }
    return collapse(element.textContent ?? '');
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
