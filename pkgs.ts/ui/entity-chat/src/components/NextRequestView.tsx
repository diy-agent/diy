// NextRequestView —— 聊天页「下次请求」预览 tab：**一个编辑器文本比较**。
//
// 「请求本质是一个 JSON/YAML 数据结构」：这里不再拆 system / tools / messages 指标，
// 只把两份请求全文（当前上下文基线 ↔ 下一次预估）按同一种序列化排出来，用公共组件
// `EditorDiff`（行级 LCS + 行号 + ± 底色 + 层次折叠）直接比 —— VS Code 并排 diff 的形态。
//
// **未变长段不折叠**（`collapseUnchanged={false}`，2026-12-20 用户）：这个 tab 要回答的是
// 「下一次请求的上下文长什么样」，变了哪几行用高亮 + 右侧概览色块看；把未变部分成折叠
// 一行时，面板上只剩那几行新增（比如一段 git 输出）——没头没尾，用户认不出是上下文 yaml。
//
// 显示成 YAML（`YAML_DIFF_FORMAT`：多行 system 接成子节点、键序不变）而不是紧凑 JSON 单行：
// 每个字段 / 每条消息一行，diff 才看得出「改了哪几行」（`system` 里的多行不再是一整行转义串）。

import * as React from 'react';

import type { NextRequestPreview } from '@diy-agent/protocol';

import { useDraft } from '../drafts';
import { diy2 } from '../store';
import { EditorDiff, REQUEST_DIFF_VIEWS } from './EditorDiff';

export function NextRequestView({ chatId }: { chatId: string }): React.JSX.Element {
    // 输入框里未发送的草稿会拼进下一次请求（作为一条新 user 消息）——输入几个字，diff 就多出这几个字
    const draft = useDraft(chatId, 'composer');
    const draftText = draft.text.trim();
    const [previewDraft, setPreviewDraft] = React.useState<{ chatId: string; text: string }>({
        chatId,
        text: draftText,
    });
    React.useEffect(() => {
        // 打字防抖：不是每一个字符都打一次预估 RPC
        const timer = setTimeout(() => setPreviewDraft({ chatId, text: draftText }), 250);
        return () => clearTimeout(timer);
    }, [chatId, draftText]);
    const draftForChat = previewDraft.chatId === chatId ? previewDraft.text : '';
    // 数据和房间绑在一起：切房间后、新一份回来前不拿旧房间的预览冒充（上一个房间的内容会误导）
    const [loaded, setLoaded] = React.useState<{ chatId: string; preview: NextRequestPreview } | undefined>(undefined);
    const [error, setError] = React.useState<{ chatId: string; message: string } | undefined>(undefined);
    const [tick, setTick] = React.useState(0);

    React.useEffect(() => {
        let alive = true;
        void diy2.chat
            .nextRequest(chatId, draftForChat === '' ? undefined : draftForChat)
            .then((preview) => {
                if (!alive) return;
                setLoaded({ chatId, preview });
                setError(undefined);
            })
            .catch((cause: unknown) => {
                if (alive) setError({ chatId, message: cause instanceof Error ? cause.message : String(cause) });
            });
        return () => {
            alive = false;
        };
    }, [chatId, tick, draftForChat]);

    const data = loaded?.chatId === chatId ? loaded.preview : undefined;
    const errorMessage = error?.chatId === chatId ? error.message : undefined;

    // 正在跑一轮时浅轮询（预览当前轮下一步）；空闲时打开/切回 tab 才拉一次
    React.useEffect(() => {
        if (data?.running !== true) return;
        const timer = setInterval(() => setTick((value) => value + 1), 3000);
        return () => clearInterval(timer);
    }, [data?.running]);

    if (errorMessage !== undefined) {
        return <div className="p-3 text-xs text-destructive">{errorMessage}</div>;
    }
    if (data === undefined) {
        return <div className="p-3 text-xs text-muted-foreground">读取中…</div>;
    }
    return (
        // 必须 `h-full`（不是 `flex-1`）：宿主 ChatViewSurface 的 content 包装是一块普通 div
        // （`min-h-0 flex-1 overflow-hidden`，不是 flex 容器）—— 靠 flex-1 撑高会拿到内容高度
        // （整份 YAML 两万多 px），编辑器看不到滚动视口，滚轮就滚不动（2026-12-20）。
        <div className="flex h-full min-h-0 flex-col p-2">
            {/* 没有上一次可比的、或预估本身缺条件（如房间没有 cwd）：把原因说出来，别静默只给单栏 */}
            {data.note === undefined ? null : (
                <div className="pb-1 text-xs text-muted-foreground">{data.note}</div>
            )}
            <EditorDiff
                before={data.previous?.text}
                after={data.next.text}
                views={REQUEST_DIFF_VIEWS}
                height="min-h-0 flex-1"
                collapseUnchanged={false}
                empty="（没有请求正文）"
            />
        </div>
    );
}
