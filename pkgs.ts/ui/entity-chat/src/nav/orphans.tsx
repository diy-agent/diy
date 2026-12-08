// nav/orphans.tsx —— 内建来源③：没挂在任何项目下的容器。
//
// 老数据丢过 projectId，以后还会有别的类型（stock / doc…）。按 projectId 分组的写法
// 会让它们直接消失 —— 数据还在却永远进不去。
//
// 容器下面的工作流 room 不算孤儿：它们的入口由父容器那一行画（`children.tsx`，与项目树同一份）。
// 只有「父容器没被画出来」（已关闭 / 被置顶到顶部 / 数据丢了）时才落到这里 —— 入口不能凭空消失。

import { RoomRow } from '../components/RoomRow';
import { isHiddenFromNav, visibleInProjectTree, visibleInTree } from '../model';
import type { NavContext, NavSource } from '../nav';
import { useRooms } from '../store';
import { WorkflowChildren } from './children';

function OrphansBlock({ context }: { context: NavContext }) {
    // 只订阅列表本身（见 ProjectsBlock 的同一条理由）
    const rooms = useRooms();
    const { open, host } = context;
    const projectIds = new Set(rooms.filter((room) => room.type === 'project').map((project) => project.id));
    /*
     * 侧栏里**真的会被画出来**的父容器 = 未关闭的任务（项目树里一份、置顶区里一份，两处都画子行）
     * ∪ 全部项目（项目恒在树里）。它们的子行已由父行负责，这块要去重一次 ——
     * 否则同一个工作流 room 会出现两次（父行下面一次、当孤儿一次）。
     *
     * 判据用 `visibleInTree`（未关闭）而**不是** `visibleInProjectTree`（再去掉置顶的）：
     * 置顶的任务虽然离开了项目树，却在置顶区被画出来，子行跟着到了那里
     * （2026-12-06 真机实测：按「去掉置顶」判，46 的 4 个 run 全掉进了「未归属」）。
     */
    const shownContainerIds = new Set(
        rooms
            .filter((room) => (room.type === 'task' && visibleInTree(room)) || room.type === 'project')
            .map((room) => room.id),
    );
    /*
     * 工作流 room **不算孤儿** —— 它们的入口由父容器那一行画（`children.tsx`，
     * 与项目树同一份）。只有父容器没被画出来（已关闭 / 被置顶到顶部 / 数据丢了）时
     * 才落到这里：入口不能凭空消失。
     *
     * 判据从「一律排除工作流」（2026-12-05）改成「父容器没被画出来才收」：
     * 一律排除的代价是那批工作流在侧栏上彻底没有入口（用户 2026-12-06 报「太深了」）。
     */
    const orphans = rooms.filter(
        (room) =>
            room.type !== 'project' &&
            visibleInProjectTree(room) &&
            /*
             * **已关闭的工作流哪里都不进导航**（2026-12-06 用户：「导航栏请过滤掉已完成的工作流」；
             * 2026-12-08 补齐口径：关闭 = 完成 + 取消）。
             *
             * 父容器还在时 `workflowRunsOf` 就把它滤掉了；落到这里的是「父容器没被画出来」
             * 的那一批（任务已关闭 / 已置顶）—— 同一条口径要在两处都成立，否则一个已关任务
             * 的旧 run 会以「未归属」的身份重新出现在侧栏上，正是用户要求去掉的那类噪音。
             * 判据只在 `isHiddenFromNav` 里写一份（它走 `isFinishedRun`）：这里再列一遍
             * 状态名，就是第二次维护同一个口径的机会（先前 cancel 漏掉正是这么发生的）。
             * `failed` 仍然留着：它不是「结束了」，是「停在那儿、可能要救」。
             */
            !isHiddenFromNav(room) &&
            !projectIds.has(String(room.data['projectId'] ?? '')) &&
            !(room.type === 'workflow' && shownContainerIds.has(String(room.data['ownerId'] ?? ''))),
    );
    if (orphans.length === 0) return null;

    return (
        <div className={open ? 'mb-2' : 'mb-1'}>
            {open && <div className="px-2 pb-1 text-[11px] text-muted-foreground">未归属</div>}
            {orphans.map((room) => (
                <div key={room.id}>
                    <RoomRow room={room} compact={!open} onRequestDelete={host.onRequestDelete} />
                    {/* 父容器没被画出来（已关闭 / 已置顶）的工作流落在这里 —— 它名下的 run 也要有行，
                        否则「任务关了，工作流就再也点不进去」。 */}
                    <WorkflowChildren
                        owner={room}
                        rooms={rooms}
                        compact={!open}
                        onRequestDelete={host.onRequestDelete}
                    />
                </div>
            ))}
        </div>
    );
}

export const orphansSource: NavSource = {
    id: 'core:orphans',
    order: 30,
    render: (context) => <OrphansBlock context={context} />,
};
