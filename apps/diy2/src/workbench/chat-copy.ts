// chat-copy.ts —— diy2 的聊天文案（批 12 / u26：空对话提示词与输入框 placeholder 可配）。
//
// 共享组件只给缺省值（agent-ui-shadcn 的 DEFAULT_EMPTY_PROMPT / ChatViewComposer 的「说点什么…」），
// 各 app WorkItem不一样，由 app 自己在这里（或调用处）传入；改这一份即可，不用动共享包。

export const DIY2_CHAT_COPY = {
    /** 房间空对话时的提示 */
    emptyPrompt: '还没有消息。发一句，或 @ 一个 bot。',
    /** 对话输入框 placeholder */
    placeholder: '和这个实体对话…（@ 选 bot、粘贴/拖入图片）',
} as const;
