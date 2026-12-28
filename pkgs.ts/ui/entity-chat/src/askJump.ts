// askJump —— 「跳到某张提问卡」的**壳层通道**。
//
// 为什么要有这一层：待答条属于壳层（一个房间一条），但「怎么把一张卡滚进视口」只有
// 聊天面自己知道 —— chat-view 是窗口化（卡片可能还没渲染，要先 reveal），壳层直接
// querySelector 在窗口化面上会落空。

export type AskJumper = (askId: string) => void;

let jumper: AskJumper | undefined;
const flashTimers = new WeakMap<HTMLElement, number>();

/** 聊天面 mount 时注册；卸载传 undefined 注销（换房间会重挂，必须成对） */
export function registerAskJumper(next: AskJumper | undefined): void {
    jumper = next;
}

/**
 * 壳层的待答条点了某问：交给当前聊天面的 jumper；没注册就按 DOM 兜底。
 *
 * 返回有没有真跳成（false = 聊天面没挂 / 卡片不在 DOM）。调用方据此决定要不要切回
 * 提问所在房间后重试（u63：中点在看 worker 会话时，AskCard 没挂载）。
 */
export function jumpToAsk(askId: string): boolean {
    if (jumper !== undefined) {
        jumper(askId);
        return true;
    }
    return flashAskCard(askId, { scroll: true });
}

/**
 * 闪一下：一两轮之后卡片长得都一样，跳过去得让人知道「是哪张」。
 *
 * 找不到元素返回 false，交给调用方重试 —— 窗口化表面上「刚 reveal」到「真渲染」之间
 * 隔着一次提交。
 */
export function flashAskCard(askId: string, opts: { scroll?: boolean } = {}): boolean {
    // 同一个 askId 可能同时存在多份（隐藏的旧视图里也留着 DOM）——只认可见的那一份，
    // 否则会闪在看不见的地方（用户看不到反馈）
    const element = [...document.querySelectorAll<HTMLElement>(`[data-ask-id="${askId}"]`)].find(
        (candidate) => candidate.getClientRects().length > 0,
    );
    if (element === undefined) return false;
    if (opts.scroll === true) element.scrollIntoView({ block: 'center', behavior: 'smooth' });
    element.classList.add('ring-2', 'ring-sky-400');
    const previous = flashTimers.get(element);
    if (previous !== undefined) window.clearTimeout(previous);
    flashTimers.set(
        element,
        window.setTimeout(() => {
            element.classList.remove('ring-2', 'ring-sky-400');
            flashTimers.delete(element);
        }, 1600),
    );
    return true;
}

/**
 * 等卡片真的出现再闪（最多 1 秒）。
 *
 * 用在「已经让表面扩了窗口」之后：扩窗是状态更新，DOM 要下一次提交才有。
 */
export function flashAskCardWhenRendered(askId: string, tries: number): void {
    const attempt = (left: number): void => {
        if (flashAskCard(askId, { scroll: true })) return;
        if (left <= 0) return;
        window.setTimeout(() => attempt(left - 1), 50);
    };
    attempt(tries);
}

/**
 * 跳到**一条聊天气泡**（账本条目上的「来自哪句话」点它）。
 *
 * 与 `flashAskCard` 同一套做法：按 data 属性找人、滚进视口、闪一下边框。
 * 不引 jumper 注册表：消息条目不跨表面注册（每个表面都渲染同一条消息），
 * `querySelector` 找**可见**那一份即可，找不到就静默失败（老数据没有来源，点了不该报错）。
 */
export function jumpToMessage(messageId: string): boolean {
    const element = [...document.querySelectorAll<HTMLElement>(`[data-message-id="${CSS.escape(messageId)}"]`)].find(
        (candidate) => candidate.getClientRects().length > 0,
    );
    if (element === undefined) return false;
    element.scrollIntoView({ block: 'center', behavior: 'smooth' });
    element.classList.add('ring-2', 'ring-sky-400', 'rounded-md');
    const previous = flashTimers.get(element);
    if (previous !== undefined) window.clearTimeout(previous);
    flashTimers.set(
        element,
        window.setTimeout(() => {
            element.classList.remove('ring-2', 'ring-sky-400', 'rounded-md');
            flashTimers.delete(element);
        }, 1600),
    );
    return true;
}
