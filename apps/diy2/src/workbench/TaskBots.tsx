// TaskBots.tsx —— 「Bot」列表（2026-12-04 用户：bot 列表是新的，列到左栏）。
//
// **只列当前 room 自己的 bot**（用户 2026-12-04 纠正：rooms 之间不能互相汇总 ——
// 这里列的是「这个房间可以 @ 的成员」）。任务房只有任务助手，工作流房是 dev / review。
//
// 数据只读 `botProfiles.rows()`（每个席位一行，服务端已按房间 × 成员算好状态与模型）；
// 头像与模型 chip **复用会话面那两个组件**，只读场景走 `ModelChip readonly` ——
// 不在这里另画一枚「长得像」的 chip（用户 2026-12-04：可以给能力参数，不要再写一套）。

import * as React from 'react';

import { BotAvatar, ModelChip, STATE_TEXT, useBotRows, useSelectedRoom } from '@diy-agent/entity-chat';

const STATE_TONE: Record<string, string> = {
    running: 'text-sky-500',
    asking: 'text-amber-600',
    'needs-attention': 'text-destructive',
    idle: 'text-muted-foreground',
};

export function TaskBotsView(): React.JSX.Element {
    const room = useSelectedRoom();
    const roomId = room?.id ?? '';
    const { rows, loaded, error } = useBotRows(true);

    /** **只列这个 room 自己的 bot**（跨 room 汇总会把所有工作流的 dev/review 都堆到任务页） */
    const mine = React.useMemo(
        () =>
            rows
                .filter((row) => row.roomId === roomId)
                .sort((a, b) => a.botName.localeCompare(b.botName)),
        [rows, roomId],
    );

    if (room === undefined) {
        return <div className="p-3 text-xs text-muted-foreground">没有选中的任务</div>;
    }
    if (error !== null) {
        return <div className="p-3 text-xs text-destructive">{error}</div>;
    }
    if (!loaded) {
        return <div className="p-3 text-xs text-muted-foreground">读取 bot 列表…</div>;
    }
    if (mine.length === 0) {
        return <div className="p-3 text-xs text-muted-foreground">这个任务还没有 bot</div>;
    }

    return (
        <ul className="flex flex-col gap-1 p-2">
            {mine.map((row) => {
                return (
                    <li key={`${row.roomId}:${row.botId}`} className="rounded-md border border-border px-2 py-1.5">
                        <div className="flex items-center gap-2">
                            <BotAvatar
                                author={{ id: row.botId, name: row.botName, color: row.botColor, role: 'bot' }}
                                roomId={row.roomId}
                                size={20}
                            />
                            <span className="min-w-0 flex-1 truncate text-xs font-medium" title={row.botName}>
                                {row.botName}
                            </span>
                            {/* 模型参数：只读（左栏只看不改；改模型去会话底栏 / 配置页） */}
                            <ModelChip value={row.modelKey ?? ''} readonly />
                        </div>
                        <div className="mt-1 flex items-center gap-2 text-xs text-muted-foreground">
                            <span className={`shrink-0 ${STATE_TONE[row.state] ?? ''}`}>
                                {STATE_TEXT[row.state] ?? row.state}
                            </span>
                            {row.queued !== undefined && row.queued > 0 && <span>排队 {String(row.queued)}</span>}
                        </div>
                    </li>
                );
            })}
        </ul>
    );
}
