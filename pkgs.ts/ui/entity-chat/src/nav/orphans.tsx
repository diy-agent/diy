// nav/orphans.tsx —— 内建来源③：没挂在任何项目下的容器。
//
// 老数据丢过 projectId，以后还会有别的类型（stock / doc…）。按 projectId 分组的写法
// 会让它们直接消失 —— 数据还在却永远进不去。
//
// 任务下面的工作流 room 不算孤儿：它们的入口由父任务那一行画（`children.tsx`，与项目树同一份）。
// 只有「父任务没被画出来」（已关闭 / 被置顶到顶部 / 数据丢了）时才落到这里 —— 入口不能凭空消失。

import { RoomRow } from '../components/RoomRow';
import { visibleInProjectTree } from '../model';
import type { NavContext, NavSource } from '../nav';
import { useRooms } from '../store';
import { WorkflowChildren } from './children';

function OrphansBlock({ context }: { context: NavContext }) {
    // 只订阅列表本身（见 ProjectsBlock 的同一条理由）
    const rooms = useRooms();
    const { open, host } = context;
    const projectIds = new Set(rooms.filter((room) => room.type === 'project').map((project) => project.id));
    // 侧栏里**真的会被画出来**的任务：项目树画挂项目的、这块画剩下的，两处合起来正是
    // 全部 `visibleInProjectTree` 的任务。它们的子行已由父行负责，这块再去重一次 ——
    // 否则同一个工作流 room 会出现两次（父行下面一次、当孤儿一次）。
    const shownTaskIds = new Set(
        rooms.filter((room) => room.type === 'task' && visibleInProjectTree(room)).map((room) => room.id),
    );
    const orphans = rooms.filter(
        (room) =>
            room.type !== 'project' &&
            visibleInProjectTree(room) &&
            !projectIds.has(String(room.data['projectId'] ?? '')) &&
            !(room.type === 'workflow' && shownTaskIds.has(String(room.data['taskId'] ?? ''))),
    );
    if (orphans.length === 0) return null;

    return (
        <div className={open ? 'mb-2' : 'mb-1'}>
            {open && <div className="px-2 pb-1 text-[11px] text-muted-foreground">未归属</div>}
            {orphans.map((room) => (
                <div key={room.id}>
                    <RoomRow room={room} compact={!open} onRequestDelete={host.onRequestDelete} />
                    {/* 孤儿任务同样有它自己的工作流 room（任务没挂项目，不代表它没跑过工作流） */}
                    <WorkflowChildren
                        task={room}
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
