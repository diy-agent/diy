// page-actions.ts —— 让 agent 在用户页面上「动手」：按文字点击 / 滚到某元素或页顶页底。
//
// 与 guidePage（只高亮指路、不操作）分开：这里是**真执行**（el.click() / scrollIntoView / scrollTo），
// 适合「展开已迁移的项 → 定位到最后一项」「点开始迁移」这类。页面桥（usePageBridge）收到
// `page.act` 命令时调它；任何页面都能直接用。操作后 agent 可再调 read_page 看新状态。
//
// 纯 DOM（框架无关）；找目标复用 page-guide 的 findGuideTarget（按可见文字 / aria-label / 标题 / placeholder）。

import { findGuideTarget } from './page-guide';

export type PageActionInput =
    | { action: 'click'; text: string }
    | { action: 'scroll'; text?: string; to?: 'top' | 'bottom' };

export interface PageActionResult {
    ok: boolean;
    /** 命中的目标文字（或滚到的位置 'top' / 'bottom'） */
    matched?: string;
    error?: string;
}

function matchedTextOf(el: Element): string {
    return (el.getAttribute('aria-label') ?? el.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 80);
}

/** 在用户页面上执行一个动作（click / scroll）；返回是否成功与命中的目标文字 */
export function runPageAction(input: PageActionInput): PageActionResult {
    if (typeof document === 'undefined' || document.body === null) {
        return { ok: false, error: '没有 document（非浏览器环境）' };
    }
    if (input.action === 'click') {
        const text = input.text.trim();
        if (text === '') return { ok: false, error: 'click 需要 text（目标元素的可见文字）' };
        const target = findGuideTarget(text);
        if (target === null) return { ok: false, error: `找不到文字「${text}」对应的元素` };
        if (typeof target.scrollIntoView === 'function') {
            target.scrollIntoView({ block: 'center', inline: 'center' });
        }
        if (typeof (target as HTMLElement).click === 'function') {
            (target as HTMLElement).click();
        } else {
            target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        }
        return { ok: true, matched: matchedTextOf(target) };
    }

    const text = input.text?.trim() ?? '';
    if (text !== '') {
        const target = findGuideTarget(text);
        if (target === null) return { ok: false, error: `找不到文字「${text}」对应的元素` };
        if (typeof target.scrollIntoView !== 'function') {
            return { ok: false, error: '当前环境不支持 scrollIntoView' };
        }
        target.scrollIntoView({ block: 'center', inline: 'center' });
        return { ok: true, matched: matchedTextOf(target) };
    }
    const to = input.to ?? 'bottom';
    const scroller = document.scrollingElement ?? document.documentElement;
    const top = to === 'top' ? 0 : scroller.scrollHeight;
    if (typeof window.scrollTo === 'function') window.scrollTo(0, top);
    scroller.scrollTop = top;
    return { ok: true, matched: to };
}
