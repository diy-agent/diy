// ComposerBar —— 输入框大框**最底下一行**：上下文 · 模型 · 作业。
//
// 用户 2026-11-24：「把上下文、model 和 job 都放到输入框内部大框框的最下面，和其他 agent 类似」，
// 随后在选型（A 方案）里定了这枚作业 chip 的位置。三个 chip 都**不解释自己是什么** ——
// 它们共处一行、各带图标，本身就是「这轮拿什么、用谁、还有什么在跑」三件事的一览。
//
// 这一层属于**壳**（`App.tsx` 渲染、由两个 surface 摆进各自的 composer 底栏）：
// 模型弹窗 / 上下文压缩的状态都在壳里，surface 不该各长一份。

import { Square } from 'lucide-react';
import * as React from 'react';

import { useComposerMentions } from '../composerMentions';
import { useMentionCandidates } from '../mentions';
import { conversationOf } from '../store';
import { BotConfigChip } from './BotConfigChip';
import { ContextPanel } from './ContextPanel';
import { CostChip } from './CostChip';
import { JobsChip } from './JobsChip';
import { RequestCompositionPanel } from './RequestCompositionPanel';
import { TurnTracePanel } from './TurnTracePanel';
import type { Room } from '../model';
import { Button } from '@diy-agent/ui-shadcn';

export function ComposerBar({ room, onManageRoles }: { room: Room; onManageRoles?: () => void }) {
    return (
        <div className="flex flex-wrap items-center gap-1.5">
            <CurrentBot room={room} />
            <ContextPanel room={room} side="up" />
            {/* 「这一轮实际发了什么」（u21）：与上下文档位相邻 —— 前者说「占了多少」，
                后者说「为啥占这么多」。后端没有这个接口时它自己不渲染。 */}
            <RequestCompositionPanel room={room} side="up" />
            {/* 「这一轮怎么跑的」（u28）：与被上一个相邻 —— 一个说内容，一个说过程。
                数据来自内存（不跳 Jaeger），跑着的时候每 2 秒刷。 */}
            <TurnTracePanel room={room} />
            <CostChip room={room} />
            <BotConfigChip room={room} onManageRoles={onManageRoles} />
            <JobsChip />
            {/* 「全部停止」暂驻在这里（用户 2026-11-24）：房间状态条不再说「谁在跑」，
                但停的能力不能跟着消失 —— 单停在这一轮的底行，全停在这里。 */}
            <StopAll roomId={room.id} />
        </div>
    );
}

/**
 * 「这句话发给谁」——输入框里 @ 谁就显示谁；没 @ 显示主 bot。
 *
 * 为什么放在底栏而不是消息流里（用户 2026-12-04）：多 bot 的工作流 room 里，
 * 「我现在这句话是发给谁」是**发之前**就要确认的事；发出去之后消息自带署名，不需要再标。
 * @ 了多个时叠头像 + 悬停列表，不占横向空间（多 bot 的房间里成员可以有五六个）。
 */
function CurrentBot({ room }: { room: Room }) {
    const candidates = useMentionCandidates(room.id);
    const mentioned = useComposerMentions(room.id);
    if (candidates.length === 0) return null;
    const main = candidates[0];
    if (main === undefined) return null;
    const shown = mentioned.length === 0 ? [main] : candidates.filter((item) => mentioned.includes(item.id));
    const list = shown.length === 0 ? [main] : shown;

    const face = (candidate: (typeof candidates)[number], index: number): React.JSX.Element => (
        <span
            key={candidate.id}
            title={candidate.name}
            style={{ backgroundColor: candidate.color }}
            className={`inline-flex size-5 items-center justify-center rounded-full text-xs text-background ${
                index === 0 ? '' : '-ml-1.5'
            }`}
        >
            {candidate.name.slice(0, 1)}
        </span>
    );

    return (
        <span className="group/mention relative inline-flex items-center gap-1">
            <span className="inline-flex items-center">
                {list.slice(0, 3).map(face)}
                {list.length > 3 && <span className="ml-0.5 text-xs text-muted-foreground">+{list.length - 3}</span>}
            </span>
            <span className="max-w-40 truncate text-xs text-muted-foreground">
                {list.length === 1 ? list[0]?.name : `${list.length} 个`}
            </span>
            {/* 多 bot：悬停才展开名单（绝对定位，不占底栏空间） */}
            {list.length > 1 && (
                <span className="absolute bottom-full left-0 z-20 hidden min-w-32 flex-col gap-0.5 rounded-md border border-border bg-popover p-1 shadow-md group-hover/mention:flex">
                    {list.map((item) => (
                        <span key={item.id} className="flex items-center gap-1.5 rounded-sm px-1 py-0.5 text-xs">
                            {face(item, 0)}
                            {item.name}
                        </span>
                    ))}
                </span>
            )}
        </span>
    );
}

/** 有人在跑才出现：没人跑时它只是一枚没用的红按钮 */
function StopAll({ roomId }: { roomId: string }) {
    const conversation = React.useMemo(() => conversationOf(roomId), [roomId]);
    const state = React.useSyncExternalStore(conversation.subscribe, conversation.get, conversation.get);
    if (!state.running) return null;
    return (
        <Button
            variant="outline"
            size="xs"
            onClick={() => conversation.cancel()}
            title="停掉这一轮的全部成员"
            className="ml-auto gap-1 text-muted-foreground"
        >
            <Square className="size-2.5" />
            全部停止
        </Button>
    );
}
