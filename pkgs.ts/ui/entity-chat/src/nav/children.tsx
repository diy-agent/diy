// nav/children.tsx —— 「任务 / 项目 → 它名下挂的工作流 room」这一段树。
//
// 项目树与未归属**两处都要画**（任务可能挂在项目下，也可能是孤儿），所以只有一份实现：
// 各写一遍的话，缩进 / 收起态 / 行上动作迟早各走一路，而这两处的验收是同一条
// （2026-12-01 需求：侧栏任务下出现工作流 room）。
//
// 这里只管「画子行」，不认识「哪些容器该被画」—— 那由调用方（nav 块）决定，
// 因为「未归属要不要把它算成孤儿」正是调用方自己的判断（见 `orphans.tsx`）。
//
// 2026-12-06 两次口径变化，都在这一个文件里收口：
//   ① **挂回去**：2026-12-05 曾把子行整个摘掉（「侧栏只放容器」），结果工作流在导航上
//      彻底没有入口 —— 只能先进任务、再在右侧「工作流」view 里找，用户原话
//      「重新把工作流挂到导航树上任务下，现在太深了，很难用」。现在挂回来：
//      它们本来就是任务/项目的执行，在树里是**一层**子节点，不是新的层级。
//   ② **带状态**：用户同时要求「workflow room 的状态也要提示出来，和任务的提示类似，
//      要完整提示」—— 行上的形状 / 颜色 / 状态字 / 阶段进度都由 `RoomRow` 统一画
//      （它本来就有工作流那一支，只是数据一直没喂给它，见 entity-runtime 的 `flowRoomData`）。

import * as React from 'react';

import { RoomRow } from '../components/RoomRow';
import { workflowRunsOf, type Room } from '../model';

export function WorkflowChildren({
    owner,
    rooms,
    compact,
    onRequestDelete,
}: {
    /** 父容器（任务或项目）：子行按它的 id 找（`data.ownerId`） */
    owner: Room;
    /** 整份房间列表（与父行同一份快照，别再各自 filter 出数组 —— 引用一变 `memo` 就失效） */
    rooms: Room[];
    compact: boolean;
    onRequestDelete: (room: Room) => void;
}) {
    // 挂载时算一次就够：`rooms` 引用只在列表真变时换（见 projects.tsx 的同一条理由）
    const runs = workflowRunsOf(owner, rooms);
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
