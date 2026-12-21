// a11y-snapshot.ts —— 通用页面可访问性快照（DOM → playwright-cli 风格的 aria 树文本）。
//
// 为什么要有它：bot 要「看页面上现在显示什么」（自诊断 / 回答界面问题）时，读 HTML 又噪又不稳，
// 像素图更不可用；playwright-cli 的 `snapshot` 证明「role + 可读名 + 状态」的可访问性树最好用。
// 这份实现**不依赖 Playwright / CDP**（任何浏览器页面里都能算），服务端通过页面桥（usePageBridge）
// 按需取；页面上也可以直接 `window.__diyA11y?.()` 自取。
//
// 输出（与 playwright-cli 的 aria snapshot 同形，缩进 2 空格；节点/字符有上限）：
//   - main:
//     - heading "等待开始" [level=1]
//     - text: 库版本 132 / 134 · 本次 2 项待迁移
//     - button "开始迁移"

export interface PageSnapshotOptions {
    /** 最多下钻几层（缺省 12） */
    maxDepth?: number;
    /** 最多输出多少行（缺省 400） */
    maxNodes?: number;
    /** 输出字符上限（缺省 20000） */
    maxChars?: number;
}

/** 整棵子树都跳过（不是内容）的标签 */
const SKIP_TAGS = new Set(['script', 'style', 'noscript', 'template', 'head', 'meta', 'link', 'title', 'base', 'svg']);

/** 原子角色：名称就是它自己（不再往下钻子节点 —— 否则按钮里的 span 文字会重复一遍） */
const ATOMIC_ROLES = new Set([
    'button',
    'link',
    'heading',
    'img',
    'textbox',
    'searchbox',
    'checkbox',
    'radio',
    'combobox',
    'switch',
    'slider',
    'spinbutton',
    'tab',
    'menuitem',
    'option',
    'progressbar',
    'separator',
]);

function collapseText(text: string): string {
    return text.replace(/\s+/g, ' ').trim();
}

function truncate(text: string, max: number): string {
    return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function implicitRoleOf(el: Element): string | undefined {
    const tag = el.tagName.toLowerCase();
    switch (tag) {
        case 'button':
        case 'summary':
            return 'button';
        case 'a':
            return el.hasAttribute('href') ? 'link' : undefined;
        case 'h1':
        case 'h2':
        case 'h3':
        case 'h4':
        case 'h5':
        case 'h6':
            return 'heading';
        case 'nav':
            return 'navigation';
        case 'main':
            return 'main';
        case 'header':
            return 'banner';
        case 'footer':
            return 'contentinfo';
        case 'aside':
            return 'complementary';
        case 'ul':
        case 'ol':
            return 'list';
        case 'li':
            return 'listitem';
        case 'table':
            return 'table';
        case 'thead':
        case 'tbody':
        case 'tfoot':
            return 'rowgroup';
        case 'tr':
            return 'row';
        case 'th':
            return 'columnheader';
        case 'td':
            return 'cell';
        case 'img':
            return el.getAttribute('alt') === '' ? 'presentation' : 'img';
        case 'input': {
            const type = (el.getAttribute('type') ?? 'text').toLowerCase();
            if (type === 'hidden') return undefined;
            if (['button', 'submit', 'reset', 'image', 'file'].includes(type)) return 'button';
            if (type === 'checkbox') return 'checkbox';
            if (type === 'radio') return 'radio';
            if (type === 'range') return 'slider';
            if (type === 'number') return 'spinbutton';
            if (type === 'search') return 'searchbox';
            return 'textbox';
        }
        case 'textarea':
            return 'textbox';
        case 'select':
            return 'combobox';
        case 'option':
            return 'option';
        case 'dialog':
            return 'dialog';
        case 'form':
            return 'form';
        case 'progress':
            return 'progressbar';
        case 'article':
            return 'article';
        case 'figure':
            return 'figure';
        case 'details':
            return 'group';
        case 'section':
            return el.hasAttribute('aria-label') || el.hasAttribute('aria-labelledby') ? 'region' : undefined;
        default:
            break;
    }
    const editable = el.getAttribute('contenteditable');
    if (editable === '' || editable === 'true' || editable === 'plaintext-only') return 'textbox';
    return undefined;
}

function roleOf(el: Element): string | undefined {
    const explicit = el.getAttribute('role');
    if (explicit !== null && collapseText(explicit) !== '') {
        return collapseText(explicit).split(/\s+/)[0]?.toLowerCase();
    }
    return implicitRoleOf(el);
}

function isHidden(el: Element): boolean {
    if (el.hasAttribute('hidden')) return true;
    if (el.getAttribute('aria-hidden') === 'true') return true;
    const style = (el as HTMLElement).style;
    if (style !== undefined && (style.display === 'none' || style.visibility === 'hidden')) return true;
    const view = el.ownerDocument?.defaultView;
    if (view === null || view === undefined) return false;
    const computed = view.getComputedStyle(el);
    return computed.display === 'none' || computed.visibility === 'hidden' || computed.visibility === 'collapse';
}

function labelsTextOf(el: Element): string {
    const doc = el.ownerDocument;
    if (doc === null) return '';
    const id = el.getAttribute('id');
    if (id !== null && id !== '') {
        for (const label of Array.from(doc.querySelectorAll('label'))) {
            if (label.getAttribute('for') === id) {
                const text = collapseText(label.textContent ?? '');
                if (text !== '') return text;
            }
        }
    }
    const wrapping = el.closest('label');
    if (wrapping !== null) {
        const text = collapseText(wrapping.textContent ?? '');
        if (text !== '') return text;
    }
    return '';
}

function accessibleNameOf(el: Element, role: string | undefined): string {
    const aria = el.getAttribute('aria-label');
    if (aria !== null && collapseText(aria) !== '') return truncate(collapseText(aria), 120);
    const labelledby = el.getAttribute('aria-labelledby');
    if (labelledby !== null && labelledby.trim() !== '') {
        const parts: string[] = [];
        for (const id of labelledby.split(/\s+/)) {
            const target = el.ownerDocument?.getElementById(id);
            const text = collapseText(target?.textContent ?? '');
            if (text !== '') parts.push(text);
        }
        if (parts.length > 0) return truncate(parts.join(' '), 120);
    }
    const tag = el.tagName.toLowerCase();
    if (tag === 'img') {
        const alt = el.getAttribute('alt');
        if (alt !== null && collapseText(alt) !== '') return truncate(collapseText(alt), 120);
    }
    if (tag === 'input' || tag === 'textarea' || tag === 'select') {
        const label = labelsTextOf(el);
        if (label !== '') return truncate(label, 120);
        const placeholder = el.getAttribute('placeholder');
        if (placeholder !== null && collapseText(placeholder) !== '') return truncate(collapseText(placeholder), 120);
        if (tag === 'input') {
            const type = (el.getAttribute('type') ?? 'text').toLowerCase();
            if (['button', 'submit', 'reset'].includes(type)) {
                const value = (el as HTMLInputElement).value;
                if (value !== '') return truncate(collapseText(String(value)), 120);
            }
        }
    }
    if (role !== undefined && ATOMIC_ROLES.has(role)) {
        const text = collapseText(el.textContent ?? '');
        if (text !== '') return truncate(text, 120);
    }
    const title = el.getAttribute('title');
    if (title !== null && collapseText(title) !== '') return truncate(collapseText(title), 120);
    return '';
}

function headingLevelOf(el: Element): number | undefined {
    const tag = el.tagName.toLowerCase();
    if (/^h[1-6]$/.test(tag)) return Number(tag.slice(1));
    const aria = el.getAttribute('aria-level');
    if (aria !== null && aria.trim() !== '') {
        const level = Number(aria);
        if (Number.isInteger(level) && level >= 1 && level <= 9) return level;
    }
    return undefined;
}

function statesOf(el: Element, role: string | undefined): string[] {
    const states: string[] = [];
    if (role === 'heading') {
        const level = headingLevelOf(el);
        if (level !== undefined) states.push(`level=${String(level)}`);
    }
    const disabled =
        el.getAttribute('aria-disabled') === 'true' || (el as HTMLButtonElement).disabled === true;
    if (disabled) states.push('disabled');
    if (role === 'checkbox' || role === 'radio' || role === 'switch') {
        const checked =
            el.getAttribute('aria-checked') === 'true' || (el as HTMLInputElement).checked === true;
        if (checked) states.push('checked');
    }
    if (el.getAttribute('aria-pressed') === 'true') states.push('pressed');
    const expanded = el.getAttribute('aria-expanded');
    if (expanded === 'true' || expanded === 'false') states.push(expanded === 'true' ? 'expanded' : 'collapsed');
    if (
        el.getAttribute('aria-selected') === 'true' ||
        (el as HTMLOptionElement).selected === true
    ) {
        states.push('selected');
    }
    const current = el.getAttribute('aria-current');
    if (current !== null && current !== 'false' && current !== '') states.push('current');
    return states;
}

function quoteName(text: string): string {
    return `"${text.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/** 把一棵 DOM 写成 playwright-cli 风格的 aria 快照文本（纯函数；无 DOM 环境返回 ''） */
export function snapshotA11yTree(root?: ParentNode | null, options: PageSnapshotOptions = {}): string {
    const scope = root ?? (typeof document !== 'undefined' ? document.body : null);
    if (scope === null || scope === undefined) return '';
    const maxDepth = options.maxDepth ?? 20;
    const maxNodes = options.maxNodes ?? 400;
    const maxChars = options.maxChars ?? 20_000;
    const lines: string[] = [];
    let nodes = 0;
    let chars = 0;

    const push = (depth: number, text: string): void => {
        if (nodes >= maxNodes || chars >= maxChars) return;
        const line = `${'  '.repeat(depth)}${text}`;
        lines.push(line);
        nodes += 1;
        chars += line.length + 1;
    };

    // depth = 语义缩进层（无语义容器不上提缩进）；level = DOM 下钻层（防深嵌套；上限 = maxDepth）
    const walkElement = (el: Element, depth: number, level: number): void => {
        if (nodes >= maxNodes || chars >= maxChars) return;
        if (level > maxDepth) return;
        const tag = el.tagName.toLowerCase();
        if (SKIP_TAGS.has(tag) || isHidden(el)) return;
        const role = roleOf(el);
        if (role === 'presentation' || role === 'none') {
            walkChildren(el, depth, level);
            return;
        }
        if (role === undefined) {
            // 无语义容器不占一行，子内容上提一层
            walkChildren(el, depth, level);
            return;
        }
        const name = accessibleNameOf(el, role);
        const states = statesOf(el, role);
        const atomic = ATOMIC_ROLES.has(role);
        const label = name === '' ? '' : ` ${quoteName(name)}`;
        const stateText = states.length === 0 ? '' : ` [${states.join('][')}]`;
        push(depth, `- ${role}${label}${stateText}${atomic ? '' : ':'}`);
        if (!atomic) walkChildren(el, depth + 1, level);
    };

    const walkChildren = (parent: Node, depth: number, level: number): void => {
        for (const child of Array.from(parent.childNodes)) {
            if (nodes >= maxNodes || chars >= maxChars) return;
            if (child.nodeType === 3) {
                const text = truncate(collapseText(child.textContent ?? ''), 200);
                if (text !== '') push(depth, `- text: ${text}`);
                continue;
            }
            if (child.nodeType !== 1) continue;
            walkElement(child as Element, depth, level + 1);
        }
    };

    if (scope.nodeType === 9) {
        const body = (scope as Document).body;
        if (body !== null) walkChildren(body, 0, 0);
    } else if (scope.nodeType === 1) {
        const el = scope as Element;
        if (el.tagName.toLowerCase() === 'body') walkChildren(el, 0, 0);
        else walkElement(el, 0, 1);
    }
    return lines.join('\n');
}
