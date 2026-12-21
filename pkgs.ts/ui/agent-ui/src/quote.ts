// quote.ts —— 「选中页面文字 → 引用给助手」的纯函数口径（Doubao 式引用）。
//
// 不碰 DOM / React：选区文本怎么写进发给模型的消息、多长算有效、怎么转成 markdown 引用块
// 都在这里定一份（宿主页面只负责取 window.getSelection() 与画按钮）。

/** 一条引用最长多少字（超过就截断加省略号 —— 防止误选整页把上下文灌满） */
export const QUOTE_MAX_CHARS = 2000;

/**
 * 选区文本 → 可引用的正文；空 / 太短（< 2 字）返回 undefined。
 *
 * 规范化：统一换行、去行尾空白、压掉 3 个以上连续换行、去首尾空白、超长截断。
 */
export function normalizeQuoteText(text: string): string | undefined {
    const cleaned = text
        .replace(/\r\n?/g, '\n')
        .replace(/[ \t]+\n/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
    if (cleaned.length < 2) return undefined;
    return cleaned.length > QUOTE_MAX_CHARS ? `${cleaned.slice(0, QUOTE_MAX_CHARS - 1)}…` : cleaned;
}

/**
 * 引用 + 用户问题 → 发给助手的一条消息正文。
 *
 * 用 markdown 引用块（`> 每行`）带上原文，空一行再写问题 —— 模型与聊天界面都能识别哪段是引用。
 * 问题为空只发引用块 + 一句说明（正常 UI 里空问题发不出去，这里兜底纯函数口径）。
 */
export function formatQuotedMessage(quote: string, text: string): string {
    const quoted = quote
        .split('\n')
        .map((line) => (line.trim() === '' ? '>' : `> ${line}`))
        .join('\n');
    const question = text.trim();
    return question === '' ? `${quoted}\n\n（引用了页面上的这段内容）` : `${quoted}\n\n${question}`;
}
