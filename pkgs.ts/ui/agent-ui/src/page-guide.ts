// page-guide.ts —— 让 agent「指路」：按文字找到页面元素 → 用 driver.js 高亮 + 悬浮气泡。
//
// 选型（批 12 / u25）：高亮框 / 气泡 / 多步 tour 全部交给 driver.js（MIT，社区成熟），
// 这里只保留两件事：
//   · findGuideTarget —— 按可见文字 / aria-label / title / placeholder 找元素（工具入参是文字，
//     page-controller 是编号，两个世界之间就这一步换算）；
//   · guidePage —— 命令式入口（页面桥收到 `page.guide` 命令时调它）。
//
//   · 单步：{ text, note? } → 高亮框 + 气泡；
//   · 多步：{ steps: [{ text, note?, badge? }], focus? } → driver.js tour（下一步 / 上一步 / 完成），
//     focus 指定先从哪一步开始；
//   · 消失：durationMs（缺省单步 8s / 多步 12s）/ 用户点关闭 / Esc（driver.js 自带）。

import { driver as createDriver, type Driver, type DriveStep } from 'driver.js';

import { blockedByPageAssistant, hidePageAssistantOverlay } from './page-assistant-avoid';

export interface PageGuideStep {
    /** 目标元素的可见文字 / aria-label / title / placeholder（可写一部分） */
    text: string;
    /** 气泡里给用户的提示（多步缺省「第 N 步」，单步缺省「点这里」） */
    note?: string;
    /** 序号徽标（缺省按顺序 1、2、3…；多步时有效） */
    badge?: string;
}

export interface PageGuideOptions {
    /** 单步：目标元素的可见文字 / aria-label / title / placeholder */
    text?: string;
    /** 单步：气泡提示（缺省「点这里」） */
    note?: string;
    /** 多步：一次标出多个焦点（按 1、2、3… 顺序跑 tour）；给了就忽略 text/note */
    steps?: readonly PageGuideStep[];
    /** 多步时从第几步开始（0 起，缺省 0；那一步找不到就从第一个找到的开始） */
    focus?: number;
    /** 自动消失（毫秒；缺省单步 8000 / 多步 12000；0 = 不自动消，等用户关闭或 Esc） */
    durationMs?: number;
}

export interface PageGuideStepResult {
    badge: string;
    found: boolean;
    matched?: string;
}

export interface PageGuideResult {
    found: boolean;
    /** 第一个命中的目标文字（前 80 字；给工具结果认人） */
    matched?: string;
    /** 多步模式：每步的结果（badge / found / matched） */
    steps?: PageGuideStepResult[];
}

let activeDriver: Driver | undefined;
let dismissTimer: ReturnType<typeof setTimeout> | undefined;
/** 目标被页面助手浮窗挡住时，指路期间临时藏起助手；结束（关闭 / 自动消失 / 下一次指路）恢复 */
let guideAvoidRestore: (() => void) | undefined;

function clearDismissTimer(): void {
    if (dismissTimer !== undefined) {
        clearTimeout(dismissTimer);
        dismissTimer = undefined;
    }
}

function collapseText(text: string): string {
    return text.replace(/\s+/g, ' ').trim();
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

const INTERACTIVE_SELECTOR =
    'button, a, input, textarea, select, summary, [role="button"], [role="link"], [role="tab"], [role="menuitem"]';

/** 按文字找最像目标的那个元素（score：精确 100 / 包含 60；交互元素 +20；同分取文本短） */
export function findGuideTarget(query: string, root: ParentNode = document): Element | null {
    const target = collapseText(query);
    if (target === '') return null;
    const searchRoot = root.querySelector('body') ?? root;
    if (searchRoot === null) return null;
    let best: { el: Element; score: number; length: number } | undefined;
    for (const el of Array.from(searchRoot.querySelectorAll('*'))) {
        const tag = el.tagName.toLowerCase();
        if (tag === 'script' || tag === 'style' || tag === 'noscript' || tag === 'svg') continue;
        if (isHidden(el)) continue;
        const labels = [
            el.getAttribute('aria-label'),
            el.getAttribute('title'),
            el.getAttribute('placeholder'),
            collapseText(el.textContent ?? ''),
        ].filter((value): value is string => typeof value === 'string' && value !== '');
        let score = 0;
        for (const label of labels) {
            if (label === target) score = Math.max(score, 100);
            else if (label.includes(target)) score = Math.max(score, 60);
        }
        if (score === 0) continue;
        if (tag === 'button' || tag === 'a' || tag === 'input' || tag === 'textarea' || tag === 'select') score += 20;
        else if (el.matches(INTERACTIVE_SELECTOR)) score += 20;
        const length = collapseText(el.textContent ?? '').length;
        if (best === undefined || score > best.score || (score === best.score && length < best.length)) {
            best = { el, score, length };
        }
    }
    return best?.el ?? null;
}

/** 收起当前的高亮 / 气泡（同页同时只留一份） */
export function dismissPageGuide(): void {
    clearDismissTimer();
    const active = activeDriver;
    activeDriver = undefined;
    active?.destroy();
    guideAvoidRestore?.();
    guideAvoidRestore = undefined;
}

function matchedTextOf(el: Element): string {
    return collapseText(el.getAttribute('aria-label') ?? el.textContent ?? '').slice(0, 80);
}

/**
 * 把页面上的目标元素亮出来（driver.js）：
 *   · `guidePage({ text, note? })` 单步；
 *   · `guidePage({ steps: [{ text, note?, badge? }, …], focus? })` 多步 tour。
 */
export function guidePage(options: PageGuideOptions): PageGuideResult {
    if (typeof document === 'undefined' || document.body === null) return { found: false };
    dismissPageGuide();

    const multi = options.steps !== undefined && options.steps.length > 0;
    const rawSteps: readonly PageGuideStep[] = multi
        ? options.steps!
        : options.text !== undefined && options.text.trim() !== ''
          ? [{ text: options.text, ...(options.note === undefined ? {} : { note: options.note }) }]
          : [];
    if (rawSteps.length === 0) return { found: false };

    const found = rawSteps.map((step) => ({ step, target: findGuideTarget(step.text) }));
    // 目标被页面助手自己的浮窗挡住（批 8 / u30）：指路期间临时避让（透明 + 不接指针），关掉后恢复
    if (found.some((item) => item.target !== null && blockedByPageAssistant(item.target))) {
        guideAvoidRestore = hidePageAssistantOverlay();
    }
    if (!found.some((item) => item.target !== null)) {
        return {
            found: false,
            ...(multi
                ? { steps: rawSteps.map((step, index) => ({ badge: step.badge ?? String(index + 1), found: false })) }
                : {}),
        };
    }

    const stepResults: PageGuideStepResult[] = [];
    const driveSteps: DriveStep[] = [];
    /** 原始步号 → driver steps 里的下标（找不到的步被跳过） */
    const driveIndexOf = new Map<number, number>();
    let firstMatched: string | undefined;

    rawSteps.forEach((step, index) => {
        const badge = step.badge ?? String(index + 1);
        const target = found[index]?.target ?? null;
        if (target === null) {
            stepResults.push({ badge, found: false });
            return;
        }
        const matched = matchedTextOf(target);
        stepResults.push({ badge, found: true, ...(matched === '' ? {} : { matched }) });
        if (firstMatched === undefined && matched !== '') firstMatched = matched;
        const note = step.note !== undefined && step.note.trim() !== '' ? step.note.trim() : multi ? `第 ${badge} 步` : '点这里';
        driveIndexOf.set(index, driveSteps.length);
        driveSteps.push({
            element: target,
            popover: { title: note, ...(multi ? { description: badge } : {}) },
        });
    });

    const focusRaw = options.focus ?? 0;
    const start = driveIndexOf.get(focusRaw) ?? 0;
    const d: Driver = createDriver({
        animate: true,
        overlayColor: '#111827',
        overlayOpacity: 0.45,
        stagePadding: 4,
        stageRadius: 8,
        smoothScroll: true,
        showProgress: driveSteps.length > 1,
        progressText: '{{current}} / {{total}}',
        nextBtnText: '下一步',
        prevBtnText: '上一步',
        doneBtnText: multi ? '完成' : '知道了',
        // 单步不画「上一步」（只剩 × 关闭 + 知道了）
        showButtons: multi ? ['previous', 'next', 'close'] : ['next', 'close'],
        allowClose: true,
        onDestroyed: () => {
            if (activeDriver !== d) return;
            activeDriver = undefined;
            clearDismissTimer();
            guideAvoidRestore?.();
            guideAvoidRestore = undefined;
        },
        steps: driveSteps,
    });
    activeDriver = d;
    d.drive(start);

    const durationMs = options.durationMs ?? (multi ? 12_000 : 8_000);
    if (durationMs > 0) {
        dismissTimer = setTimeout(() => {
            if (activeDriver === d) dismissPageGuide();
        }, durationMs);
    }

    return {
        found: true,
        ...(firstMatched === undefined ? {} : { matched: firstMatched }),
        ...(multi ? { steps: stepResults } : {}),
    };
}
