// page-guide.ts —— 让 agent 「指路」：按文字找到页面元素 → 滚到视野中央 → 高亮 + 悬浮气泡。
//
// 纯 DOM（框架无关）：页面桥（usePageBridge）收到 `page.guide` 命令时调它；任何页面都能直接用。
//   · 单步：{ text, note? } → 高亮框 + 悬浮箭头气泡；
//   · 多步（长页面）：{ steps: [{ text, note? }] } → 每个焦点一个高亮框 + 大号序号徽标（1/2/3…）
//     + 各自的气泡；用文档坐标绝对定位（overlay 跟着页面滚），focus 指定先滚到第几步；
//   · 反馈式：agent 可先只给第 1 步（或一次给多步），用户做完/回话后再根据 read_page 的结果给下一步；
//   · 消失：durationMs（缺省单步 8s / 多步 12s）/ 页面任意按下 / Esc。
//
// 找目标：按可见文字 / aria-label / title / placeholder 匹配（精确 100、包含 60；交互元素 +20；文本短优先）。

export interface PageGuideStep {
    /** 目标元素的可见文字 / aria-label / title / placeholder（可写一部分） */
    text: string;
    /** 气泡里给用户的提示（多步缺省「第 N 步」，单步缺省「点这里」） */
    note?: string;
    /** 大号序号徽标（缺省按顺序 1、2、3…；多步时有效） */
    badge?: string;
}

export interface PageGuideOptions {
    /** 单步：目标元素的可见文字 / aria-label / title / placeholder */
    text?: string;
    /** 单步：气泡提示（缺省「点这里」） */
    note?: string;
    /** 多步：一次标出多个焦点（按顺序 1、2、3… + 大号序号徽标）；给了就忽略 text/note */
    steps?: readonly PageGuideStep[];
    /** 多步时一开始滚到第几步（0 起，缺省 0；那一步找不到就滚到第一个找到的） */
    focus?: number;
    /** 自动消失（毫秒；缺省单步 8000 / 多步 12000；0 = 不自动消，等点击或 Esc） */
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

const LAYER_ATTR = 'data-page-guide';
const STYLE_ID = 'diy-page-guide-style';

let activeDismiss: (() => void) | undefined;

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
    activeDismiss?.();
    activeDismiss = undefined;
}

function ensureGuideStyle(): void {
    if (typeof document === 'undefined' || document.getElementById(STYLE_ID) !== null) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent =
        '@keyframes diy-page-guide-pulse{0%,100%{box-shadow:0 0 0 3px rgba(245,158,11,.55)}50%{box-shadow:0 0 0 8px rgba(245,158,11,.12)}}';
    document.head.appendChild(style);
}

/**
 * 把页面上的目标元素亮出来：
 *   · `guidePage({ text, note? })` 单步；
 *   · `guidePage({ steps: [{ text, note? }, …], focus? })` 多步（大号 1/2/3 序号徽标 + 各自气泡，长页面跟着滚动）。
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
    if (!found.some((item) => item.target !== null)) {
        return { found: false, ...(multi ? { steps: rawSteps.map((step, index) => ({ badge: step.badge ?? String(index + 1), found: false })) } : {}) };
    }

    // 先滚到指定焦点（缺省第 0 步；那步找不到就滚到第一个找到的）
    const focusIndex = options.focus ?? 0;
    const focusItem =
        found.find((item, index) => index === focusIndex && item.target !== null) ??
        found.find((item) => item.target !== null);
    if (focusItem?.target !== null && focusItem?.target !== undefined && typeof focusItem.target.scrollIntoView === 'function') {
        focusItem.target.scrollIntoView({ block: 'center', inline: 'center' });
    }

    ensureGuideStyle();
    const layer = document.createElement('div');
    layer.setAttribute(LAYER_ATTR, '');
    layer.setAttribute('role', 'status');
    layer.setAttribute('aria-live', 'polite');
    // 文档坐标绝对定位：overlay 跟着页面滚（长页面上多个焦点都能标住）
    layer.style.cssText = 'position:absolute;left:0;top:0;width:0;height:0;pointer-events:none;z-index:2147483000;';

    const scrollX = window.scrollX;
    const scrollY = window.scrollY;
    const viewportW = window.innerWidth;
    const stepResults: PageGuideStepResult[] = [];
    let firstMatched: string | undefined;

    rawSteps.forEach((step, index) => {
        const badge = step.badge ?? String(index + 1);
        const target = found[index]?.target ?? null;
        if (target === null) {
            stepResults.push({ badge, found: false });
            return;
        }
        const rect = target.getBoundingClientRect();
        const left = rect.left + scrollX;
        const top = rect.top + scrollY;
        const pad = 4;
        const boxW = Math.max(rect.width + pad * 2, 8);
        const boxH = Math.max(rect.height + pad * 2, 8);

        const box = document.createElement('div');
        box.setAttribute('data-page-guide-box', '');
        box.style.cssText =
            `position:absolute;left:${String(left - pad)}px;top:${String(top - pad)}px;` +
            `width:${String(boxW)}px;height:${String(boxH)}px;` +
            'border:2px solid #f59e0b;border-radius:8px;box-shadow:0 0 0 3px rgba(245,158,11,.55);' +
            'animation:diy-page-guide-pulse 1.2s ease-in-out infinite;';
        layer.appendChild(box);

        // 多步才有大号序号徽标（1、2、3…），挂在框的左上角
        if (multi) {
            const badgeEl = document.createElement('div');
            badgeEl.setAttribute('data-page-guide-badge', '');
            badgeEl.textContent = badge;
            badgeEl.style.cssText =
                `position:absolute;left:${String(Math.max(left - pad - 12, 2))}px;top:${String(Math.max(top - pad - 16, 2))}px;` +
                'width:30px;height:30px;border-radius:9999px;background:#f59e0b;color:#1f2937;' +
                'display:flex;align-items:center;justify-content:center;font-size:16px;font-weight:700;' +
                'line-height:1;border:2px solid #fff;box-shadow:0 2px 8px rgba(0,0,0,.3);';
            layer.appendChild(badgeEl);
        }

        // 气泡：目标上方放得下就放上方（箭头朝下），否则放下方（箭头朝上指回目标）
        const note = step.note !== undefined && step.note.trim() !== '' ? step.note.trim() : multi ? `第 ${badge} 步` : '点这里';
        const above = rect.top >= 64;
        const centerX = Math.min(Math.max(left + rect.width / 2, 70), Math.max(70 + scrollX, scrollX + viewportW - 70));
        const bubble = document.createElement('div');
        bubble.setAttribute('data-page-guide-note', '');
        bubble.textContent = note;
        bubble.style.cssText =
            `position:absolute;left:${String(centerX)}px;top:${String(above ? top - 44 : top + boxH + 12)}px;` +
            'transform:translateX(-50%);max-width:280px;padding:6px 10px;border-radius:8px;' +
            'background:#111827;color:#fff;font-size:13px;line-height:1.4;white-space:pre-wrap;' +
            'box-shadow:0 4px 12px rgba(0,0,0,.25);';
        const arrow = document.createElement('span');
        arrow.setAttribute('aria-hidden', 'true');
        arrow.style.cssText =
            `position:absolute;left:50%;transform:translateX(-50%)${above ? '' : ' rotate(180deg)'};` +
            `${above ? 'bottom:-8px;' : 'top:-8px;'}` +
            'width:0;height:0;border-left:7px solid transparent;border-right:7px solid transparent;border-top:8px solid #111827;';
        bubble.appendChild(arrow);
        layer.appendChild(bubble);

        const matched = collapseText(target.getAttribute('aria-label') ?? target.textContent ?? '').slice(0, 80);
        stepResults.push({ badge, found: true, ...(matched === '' ? {} : { matched }) });
        if (firstMatched === undefined && matched !== '') firstMatched = matched;
    });
    document.body.appendChild(layer);

    const dismiss = (): void => {
        if (timer !== undefined) clearTimeout(timer);
        document.removeEventListener('keydown', onKey, true);
        document.removeEventListener('pointerdown', onPointerDown, true);
        layer.remove();
        activeDismiss = undefined;
    };
    const onKey = (event: KeyboardEvent): void => {
        if (event.key === 'Escape') dismiss();
    };
    const onPointerDown = (): void => {
        dismiss();
    };
    const durationMs = options.durationMs ?? (multi ? 12_000 : 8_000);
    const timer = durationMs > 0 ? setTimeout(dismiss, durationMs) : undefined;
    document.addEventListener('keydown', onKey, true);
    document.addEventListener('pointerdown', onPointerDown, true);
    activeDismiss = dismiss;

    return {
        found: true,
        ...(firstMatched === undefined ? {} : { matched: firstMatched }),
        ...(multi ? { steps: stepResults } : {}),
    };
}
