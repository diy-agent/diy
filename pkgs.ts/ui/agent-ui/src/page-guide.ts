// page-guide.ts —— 让 agent 「指路」：按文字找到页面元素 → 滚到视野中央 → 高亮 + 悬浮箭头气泡。
//
// 纯 DOM（框架无关）：页面桥（usePageBridge）收到 `page.guide` 命令时调它；任何页面都能直接用。
//   · 找目标：按可见文字 / aria-label / title / placeholder 匹配，交互元素优先、文本越短越像目标；
//   · 滚动：scrollIntoView({ block: 'center', inline: 'center' })；
//   · 高亮：目标外框（2px 琥珀色 + 脉冲光晕）；气泡在目标上方（放不下就放下方），带指向目标的三角箭头；
//   · 消失：durationMs（缺省 8s）/ 页面任意按下 / Esc。

export interface PageGuideOptions {
    /** 目标元素的可见文字 / aria-label / title / placeholder（可写一部分） */
    text: string;
    /** 气泡里给用户的提示（缺省「点这里」） */
    note?: string;
    /** 自动消失（毫秒，缺省 8000；0 = 不自动消，等点击或 Esc） */
    durationMs?: number;
}

export interface PageGuideResult {
    found: boolean;
    /** 命中的目标文字（前 80 字；给工具结果认人） */
    matched?: string;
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

const INTERACTIVE_SELECTOR = 'button, a, input, textarea, select, summary, [role="button"], [role="link"], [role="tab"], [role="menuitem"]';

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

/** 把页面上的目标元素滚到中央 + 高亮 + 悬浮箭头气泡提示 */
export function guidePage(options: PageGuideOptions): PageGuideResult {
    if (typeof document === 'undefined' || document.body === null) return { found: false };
    dismissPageGuide();
    const target = findGuideTarget(options.text);
    if (target === null) return { found: false };
    if (typeof target.scrollIntoView === 'function') {
        target.scrollIntoView({ block: 'center', inline: 'center' });
    }
    if (document.getElementById(STYLE_ID) === null) {
        const style = document.createElement('style');
        style.id = STYLE_ID;
        style.textContent =
            '@keyframes diy-page-guide-pulse{0%,100%{box-shadow:0 0 0 3px rgba(245,158,11,.55)}50%{box-shadow:0 0 0 8px rgba(245,158,11,.12)}}';
        document.head.appendChild(style);
    }
    const rect = target.getBoundingClientRect();
    const note = options.note !== undefined && options.note.trim() !== '' ? options.note.trim() : '点这里';

    const layer = document.createElement('div');
    layer.setAttribute(LAYER_ATTR, '');
    layer.setAttribute('role', 'status');
    layer.setAttribute('aria-live', 'polite');
    layer.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483000;';

    const box = document.createElement('div');
    box.setAttribute('data-page-guide-box', '');
    const pad = 4;
    box.style.cssText =
        `position:fixed;left:${String(rect.left - pad)}px;top:${String(rect.top - pad)}px;` +
        `width:${String(Math.max(rect.width + pad * 2, 8))}px;height:${String(Math.max(rect.height + pad * 2, 8))}px;` +
        'border:2px solid #f59e0b;border-radius:8px;box-shadow:0 0 0 3px rgba(245,158,11,.55);' +
        'animation:diy-page-guide-pulse 1.2s ease-in-out infinite;';
    layer.appendChild(box);

    // 气泡：目标上方放得下就放上方（箭头朝下），否则放下方（箭头朝上指回目标）
    const bubble = document.createElement('div');
    bubble.setAttribute('data-page-guide-note', '');
    const above = rect.top >= 64;
    const centerX = Math.min(Math.max(rect.left + rect.width / 2, 70), Math.max(70, window.innerWidth - 70));
    bubble.textContent = note;
    bubble.style.cssText =
        `position:fixed;left:${String(centerX)}px;top:${String(above ? rect.top - 44 : rect.bottom + 16)}px;` +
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
    const durationMs = options.durationMs ?? 8000;
    const timer = durationMs > 0 ? setTimeout(dismiss, durationMs) : undefined;
    document.addEventListener('keydown', onKey, true);
    document.addEventListener('pointerdown', onPointerDown, true);
    activeDismiss = dismiss;

    const matched = collapseText(target.getAttribute('aria-label') ?? target.textContent ?? '').slice(0, 80);
    return { found: true, ...(matched === '' ? {} : { matched }) };
}
