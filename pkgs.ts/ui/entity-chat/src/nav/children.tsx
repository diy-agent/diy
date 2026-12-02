// nav/children.tsx —— 「任务 → 它下面挂的工作流 room」这一段树。
//
// 项目树与未归属**两处都要画**（任务可能挂在项目下，也可能是孤儿），所以只有一份实现：
// 各写一遍的话，缩进 / 收起态 / 行上动作迟早各走一路，而这两处的验收是同一条
// （2026-12-01 需求：侧栏任务下出现工作流 room）。
//
// 这里只管「画子行」，不认识「哪些任务该被画」—— 那由调用方（nav 块）决定，
// 因为「未归属要不要把它算成孤儿」正是调用方自己的判断（见 `orphans.tsx`）。

import * as React from 'react';

import { RoomRow } from '../components/RoomRow';
import { workflowRunsOf, type Room } from '../model';

export function WorkflowChildren({
    task,
    rooms,
    compact,
    onRequestDelete,
}: {
    /** 父任务：子行按它的 id 找（`data.taskId`） */
    task: Room;
    /** 整份房间列表（与父行同一份快照，别再各自 filter 出数组 —— 引用一变 `memo` 就失效） */
    rooms: Room[];
    compact: boolean;
    onRequestDelete: (room: Room) => void;
}) {
    const runs = workflowRunsOf(task, rooms);
    if (runs.length === 0) return null;
    return (
        <>
            {runs.map((run) => (
                // 再缩进一层：任务相对项目已经 `ml-4`（`projects.tsx`），工作流是任务的子行。
                // 收起态（rail）没有缩进这回事，那里是一列图标。
                <div key={run.id} className={compact ? '' : 'ml-4'}>
                    <RoomRow room={run} compact={compact} onRequestDelete={onRequestDelete} />
                </div>
            ))}
        </>
    );
}
