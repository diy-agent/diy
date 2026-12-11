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

import { conversationOf, useRooms } from '../store';
import { BotConfigChip } from './BotConfigChip';
import { ContextPanel } from './ContextPanel';
import { CostChip } from './CostChip';
import { JobsChip } from './JobsChip';
import type { Room } from '../model';
import { Button } from '@diy-agent/ui-shadcn';

export function ComposerBar({ room, onManageRoles }: { room: Room; onManageRoles?: () => void }) {
    return (
        <div className="flex flex-wrap items-center gap-1.5">
            {/* 底栏不再画「bot 头像 + 名字」（用户 2026-12-09：没啥用，白占地方）——
                「这句话发给谁」看输入框里的 @ 候选：没 @ 就是主 bot，@ 了谁候选里就剩谁。 */}
            <ContextPanel room={room} side="up" />
            {/* 底栏原来有枚「执行链」按钮（u28）：弹一个小树看这一轮怎么跑的。
                2026-12-11 用户：「顺便把『执行链』这个按钮删掉」—— 区域 tab「执行」就是
                同一份数据（而且能排序、能看详情），底栏这枚是重复入口，白占一格。 */}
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
 * 按 **roomId** 画同一份底栏（2026-12-12）。
 *
 * 为什么需要它：`ComposerBar` 一直由壳按「当前选中的房间」画（`App.tsx`）。工作流页的对话
 * 是**别人家的房间**（run 的房间，不是选中房间），于是它的输入框底栏一直是空的 ——
 * 同一个对话，在任务页有「上下文 / 花费 / 模型 / 作业」，在工作流页什么都没有（用户
 * 2026-12-12：「执行中的底栏显示不统一」）。
 *
 * 不复制一份 chips：房间从 store 按 id 取，取到就交给同一个 `ComposerBar`。
 * 取不到（房间还没进列表）时什么都不画 —— 空底栏比一排「0 / —」诚实。
 */
export function ComposerBarForRoom({
    roomId,
    onManageRoles,
}: {
    roomId: string;
    onManageRoles?: () => void;
}) {
    const room = useRooms().find((item) => item.id === roomId);
    if (room === undefined) return null;
    return <ComposerBar room={room} {...(onManageRoles === undefined ? {} : { onManageRoles })} />;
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
