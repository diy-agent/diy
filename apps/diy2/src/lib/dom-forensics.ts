// dom-forensics.ts —— 「第三方改写了我们的 DOM」的判定与取证（2026-12-23）。
//
// 背景：第三方浏览器扩展 / 网页翻译会把 React 管的文本节点搬进自己的 wrapper（如
// Chrome 翻译的 `<font>`、豆包的 `Range.surroundContents`），下一次 React 提交就抛
// `removeChild / insertBefore NotFoundError`。这类报错**不是我们的 bug**，但必须以
// 可判定的证据区分「确认外部干扰」与「来源不明（可能真是我们自己的问题）」：
//
//   · 错误签名（最准）：React 18 的 DOMException 措辞 + React 19 的 TypeError 措辞
//     （PostHog #66660：`Cannot read properties of null (reading 'removeChild')`）。
//   · 翻译痕迹：`<html class="translated-ltr|rtl">`、页面里出现 `<font>`（Chrome 翻译特征）。
//   · 扩展痕迹：资源 / 属性里的 `chrome-extension://` 等扩展协议；已知扩展 DOM 标记；
//     MutationObserver 抓到「插进 React 管理子树、自己没有 React fiber 的外来 wrapper」。
//
// 纪律：页面脚本拿不到隔离世界里的扩展名 / 源码（content script isolated world），
// 所以这里只给「痕迹 + 疑似来源」，不假装能枚举装了哪些扩展。

/** 一条外来 DOM 改写的痕迹（MutationObserver 记的，环形缓冲最多 RING_MAX 条） */
export interface ForeignMutation {
    readonly at: number;
    readonly kind:
        | 'translate-font'
        | 'custom-element'
        | 'extension-marker'
        | 'extension-resource'
        | 'foreign-wrapper';
    readonly tag: string;
    /** 给人看的短说明（标签 / 属性快照，不含正文文字） */
    readonly detail: string;
}

export interface SignalGroup {
    readonly detected: boolean;
    readonly signals: readonly string[];
}

export interface DomEvidence {
    readonly translate: SignalGroup;
    readonly extension: SignalGroup;
    readonly mutations: readonly ForeignMutation[];
}

export type DomIncidentSource = 'translate' | 'extension' | 'unknown';
export type DomIncidentSeverity = 'blocking' | 'non-blocking';
export type DomIncidentAttribution = 'external_interference' | 'unknown' | 'app_error';

export interface DomIncidentClassification {
    readonly kind: 'dom-mismatch' | 'app-error';
    readonly source: DomIncidentSource;
    readonly severity: DomIncidentSeverity;
    readonly attribution: DomIncidentAttribution;
    /** 同类签名（错误消息归一后的串） */
    readonly signature: string;
}

/** 扩展协议（chrome / firefox / safari / edge） */
const EXTENSION_SCHEME_RE = /^(?:chrome|moz|safari-web|edge)-extension:\/\//i;

/** 已知扩展 / 翻译会注入的 DOM 标记（只写确凿的，宁可少写不误伤） */
const EXTENSION_MARKERS = [
    'grammarly-desktop-integration',
    '[data-gramm]',
    '[data-grammarly-part]',
    '[data-grammarly-shadow-root]',
    '[data-lastpass-icon-root]',
    '[id^="doubao"]',
    '[class*="doubao"]',
] as const;

/** React 18/19 提交阶段 DOM 不一致的错误措辞（React 19 换成 TypeError 读取 null） */
export const DOM_MISMATCH_PATTERNS: readonly string[] = [
    'is not a child of this node',
    "Failed to execute 'removeChild' on 'Node'",
    "Failed to execute 'insertBefore' on 'Node'",
    "Failed to execute 'replaceChild' on 'Node'",
    "Cannot read properties of null (reading 'removeChild')",
    "Cannot read properties of null (reading 'insertBefore')",
    "Cannot read properties of null (reading 'appendChild')",
];

/**
 * 这条错误是不是「React 提交期 DOM 对不上」（扩展 / 别的脚本动了 React 管的节点）。
 *
 * 判据两条：DOMException 的 NotFoundError，或 react-dom 那几句原话（React 18 的
 * Failed to execute 与 React 19 的 Cannot read properties of null 都认）。
 */
export function isDomMismatchError(error: unknown): boolean {
    const name = error instanceof Error ? error.name : '';
    if (name === 'NotFoundError') return true;
    const message = error instanceof Error ? error.message : String(error);
    return DOM_MISMATCH_PATTERNS.some((pattern) => message.includes(pattern));
}

/** 归一后的同类签名（React 版本 / 节点 id 差异不该拆成两类） */
export function domIncidentSignature(error: unknown): string {
    const name = error instanceof Error ? error.name : typeof error;
    const message = error instanceof Error ? error.message : String(error);
    const normalized = message
        .replace(/\s+/g, ' ')
        .replace(/#\d+/g, '#n')
        .trim()
        .slice(0, 160);
    return `${name}: ${normalized}`;
}

const RING_MAX = 30;
let ring: ForeignMutation[] = [];
let observer: MutationObserver | undefined;

function attrSnapshot(element: Element): string {
    const names = Array.from(element.attributes)
        .map((attr) => attr.name)
        .slice(0, 4);
    return names.join(',');
}

function isExtensionUrl(value: string | null): boolean {
    return value !== null && EXTENSION_SCHEME_RE.test(value.trim());
}

function matchesExtensionMarker(element: Element): boolean {
    const tag = element.tagName.toLowerCase();
    const attrs = Array.from(element.attributes);
    const id = element.getAttribute('id') ?? '';
    const cls = element.getAttribute('class') ?? '';
    if (tag === 'grammarly-desktop-integration') return true;
    for (const attr of attrs) {
        const name = attr.name.toLowerCase();
        if (name === 'data-gramm' || name === 'data-grammarly-part' || name === 'data-grammarly-shadow-root') {
            return true;
        }
        if (name === 'data-lastpass-icon-root') return true;
    }
    if (id.toLowerCase().includes('doubao')) return true;
    if (cls.toLowerCase().includes('doubao')) return true;
    return false;
}

/** 这个节点是 React 创建 / 管理的（React 在宿主 DOM 上挂内部键） */
function isReactManaged(node: Node): boolean {
    for (const key of Object.keys(node)) {
        if (key.startsWith('__reactFiber$') || key.startsWith('__reactProps$') || key.startsWith('__reactContainer$')) {
            return true;
        }
    }
    return false;
}

function insideContentEditable(node: Node): boolean {
    const element = node instanceof Element ? node : node.parentElement;
    if (element === null) return false;
    return element.closest('[contenteditable="true"]') !== null;
}

/** 判断一条新插入的节点是不是外来痕迹（纯函数，便于测） */
export function foreignMutationOf(
    node: Node,
    now: number,
    opts: { reactManagedParent?: boolean } = {},
): ForeignMutation | undefined {
    if (!(node instanceof Element)) return undefined;
    const tag = node.tagName.toLowerCase();
    const src = node.getAttribute('src') ?? node.getAttribute('href');
    if (isExtensionUrl(src)) {
        return { at: now, kind: 'extension-resource', tag, detail: attrSnapshot(node) };
    }
    if (tag === 'font') {
        return { at: now, kind: 'translate-font', tag, detail: attrSnapshot(node) };
    }
    if (matchesExtensionMarker(node)) {
        return { at: now, kind: 'extension-marker', tag, detail: attrSnapshot(node) };
    }
    if (tag.includes('-')) {
        return { at: now, kind: 'custom-element', tag, detail: attrSnapshot(node) };
    }
    const managedParent = opts.reactManagedParent === true || isReactManaged(node.parentNode ?? node);
    if (managedParent && !isReactManaged(node) && !insideContentEditable(node)) {
        return { at: now, kind: 'foreign-wrapper', tag, detail: attrSnapshot(node) };
    }
    return undefined;
}

/** 消费一批 MutationRecord（导出给单测直接喂；observer 回调只调它） */
export function recordDomMutations(records: readonly MutationRecord[], now = Date.now()): ForeignMutation[] {
    const hits: ForeignMutation[] = [];
    for (const record of records) {
        if (record.type !== 'childList') continue;
        for (const node of Array.from(record.addedNodes)) {
            const found = foreignMutationOf(node, now);
            if (found !== undefined) hits.push(found);
        }
    }
    if (hits.length > 0) {
        ring = [...ring, ...hits].slice(-RING_MAX);
    }
    return hits;
}

/** 装 MutationObserver（main.tsx 在 render 前调；返回卸载函数） */
export function installDomForensics(): () => void {
    if (typeof MutationObserver === 'undefined' || typeof document === 'undefined') return () => undefined;
    if (observer !== undefined) return () => undefined;
    observer = new MutationObserver((records) => {
        recordDomMutations(records);
    });
    observer.observe(document.documentElement, { childList: true, subtree: true });
    return () => {
        observer?.disconnect();
        observer = undefined;
    };
}

/** 单测用：清空环形缓冲 / 断开 observer */
export function resetDomForensicsForTest(): void {
    observer?.disconnect();
    observer = undefined;
    ring = [];
}

function translateSignalsOf(mutations: readonly ForeignMutation[]): string[] {
    const signals: string[] = [];
    if (typeof document === 'undefined') return signals;
    const htmlClass = document.documentElement?.className ?? '';
    if (/\btranslated-(?:ltr|rtl)\b/.test(htmlClass)) signals.push('html.translated-ltr/rtl');
    if (document.querySelector('font') !== null) signals.push('页面里有 <font> 包装（Chrome 翻译特征）');
    if (mutations.some((hit) => hit.kind === 'translate-font')) signals.push('MutationObserver 抓到新插入的 <font>');
    return [...new Set(signals)];
}

function extensionSignalsOf(mutations: readonly ForeignMutation[]): string[] {
    const signals: string[] = [];
    if (typeof document !== 'undefined') {
        for (const marker of EXTENSION_MARKERS) {
            try {
                if (document.querySelector(marker) !== null) signals.push(`DOM 标记 ${marker}`);
            } catch {
                // 非法选择器（不会发生，保险）
            }
        }
        const extensionNodes = Array.from(document.querySelectorAll('[src], [href]')).filter(
            (element) =>
                isExtensionUrl(element.getAttribute('src')) || isExtensionUrl(element.getAttribute('href')),
        );
        if (extensionNodes.length > 0) signals.push(`DOM 里有扩展协议资源（${String(extensionNodes.length)} 个）`);
    }
    try {
        const resources =
            typeof performance !== 'undefined' && typeof performance.getEntriesByType === 'function'
                ? performance.getEntriesByType('resource')
                : [];
        const extensionResources = resources.filter((entry) => isExtensionUrl(entry.name ?? ''));
        if (extensionResources.length > 0) {
            signals.push(`资源加载含扩展协议（${String(extensionResources.length)} 条）`);
        }
    } catch {
        // performance 不可用（极老环境 / 测试桩）：跳过
    }
    const kinds = new Set(mutations.map((hit) => hit.kind));
    if (kinds.has('extension-resource') || kinds.has('extension-marker')) {
        signals.push('MutationObserver 抓到扩展标记 / 资源节点');
    }
    if (kinds.has('foreign-wrapper')) {
        signals.push('MutationObserver 抓到无 React fiber 的外来 wrapper');
    }
    if (kinds.has('custom-element')) {
        signals.push('MutationObserver 抓到自定义元素（常见于扩展注入）');
    }
    return [...new Set(signals)];
}

/** 现算一份取证（DOM 现状 + 最近 30 条 mutation 痕迹） */
export function collectDomEvidence(): DomEvidence {
    const mutations = [...ring];
    const translateSignals = translateSignalsOf(mutations);
    const extensionSignals = extensionSignalsOf(mutations);
    return {
        translate: { detected: translateSignals.length > 0, signals: translateSignals },
        extension: { detected: extensionSignals.length > 0, signals: extensionSignals },
        mutations: mutations.slice(-8),
    };
}

/** 进遥测 / 诊断文案的纯对象（不含正文；mutation 只留结构） */
export function evidenceToJSON(evidence: DomEvidence): Record<string, unknown> {
    return {
        translate: { detected: evidence.translate.detected, signals: [...evidence.translate.signals] },
        extension: { detected: evidence.extension.detected, signals: [...evidence.extension.signals] },
        mutations: evidence.mutations.map((hit) => ({ kind: hit.kind, tag: hit.tag, detail: hit.detail })),
    };
}

/**
 * 判定 + 分级（纯函数，便于钉住判据）。
 *
 *   · 翻译痕迹优先于扩展痕迹（Chrome 翻译是最常见的那一个，且会落 `<font>`）；
 *   · 确认外部干扰 + 窗口内重复（≥2）= **障碍性**（用户可感知的持续报错 → 直接提示）；
 *     单次 = **非障碍**（自愈了 → 低打扰角标，不打断）；
 *   · 没有痕迹 = **未知**（可能真是我们自己的问题 → 不进用户提示，只走 OTel 日志 + 指标）。
 */
export function classifyDomIncident(input: {
    error: unknown;
    evidence: DomEvidence;
    occurrencesInWindow?: number;
}): DomIncidentClassification {
    const signature = domIncidentSignature(input.error);
    if (!isDomMismatchError(input.error)) {
        return { kind: 'app-error', source: 'unknown', severity: 'non-blocking', attribution: 'app_error', signature };
    }
    const source: DomIncidentSource = input.evidence.translate.detected
        ? 'translate'
        : input.evidence.extension.detected
          ? 'extension'
          : 'unknown';
    const external = source !== 'unknown';
    const occurrences = input.occurrencesInWindow ?? 1;
    return {
        kind: 'dom-mismatch',
        source,
        severity: external && occurrences >= 2 ? 'blocking' : 'non-blocking',
        attribution: external ? 'external_interference' : 'unknown',
        signature,
    };
}
