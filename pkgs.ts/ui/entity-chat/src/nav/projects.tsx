// nav/projects.tsx —— 内建来源①：项目树（项目 → 它下面未关闭的任务）。
//
// 三块内建来源都长这样：导出一个 `NavSource`，注册在 `nav/index.ts`。它们和将来插件
// 贡献的来源**没有任何区别**（同一个 render 契约），所以这条路一直被走着 —— 插件那条
// 路才不会在某个改动里悄悄烂掉。

import { Plus } from 'lucide-react';
import * as React from 'react';

import { RoomRow } from '../components/RoomRow';
import { roomTitle, visibleInProjectTree, type Room } from '../model';
import type { NavContext, NavSource } from '../nav';
import { useRooms } from '../store';
import { WorkflowChildren } from './children';

// 只存「收起了哪些」（而不是「展开了哪些」）：新项目默认展开才符合预期，
// 而且这份名单会自愈 —— 项目删了只是多一个用不到的 id，不用清理。
const COLLAPSED_KEY = 'entity-chat:collapsed-projects';

function loadCollapsed(): ReadonlySet<string> {
    try {
        const raw: unknown = JSON.parse(localStorage.getItem(COLLAPSED_KEY) ?? '[]');
        if (!Array.isArray(raw)) return new Set();
        return new Set(raw.filter((item): item is string => typeof item === 'string'));
    } catch {
        return new Set();
    }
}

function ProjectsBlock({ context }: { context: NavContext }) {
    // 只订阅列表：别的房间来了一条消息（`lastActivity` 变了）时这个引用不变，
    // 块本身不重渲 —— 那一行的「最后活动」由行自己订阅。
    const rooms = useRooms();
    const { open, host } = context;
    const projects = rooms.filter((room) => room.type === 'project');

    const [collapsed, setCollapsed] = React.useState<ReadonlySet<string>>(loadCollapsed);
    const toggleCollapsed = React.useCallback((id: string) => {
        setCollapsed((current) => {
            const next = new Set(current);
            if (!next.delete(id)) next.add(id);
            try {
                localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...next]));
            } catch {
                /* 存储不可用：本次运行仍然生效 */
            }
            return next;
        });
    }, []);

    return (
        <>
            {/* 这里原来有一行「项目」小标题 + 右侧的＋（新建项目）。两样都搬到 Sidebar 头了
                （用户 2026-11-24：「项目」这个字符串删掉，新建放到外面）。理由：分组标题不提供信息
                —— 树里的文件夹图标已经说明它下面是项目；而新建是侧栏级动作，不属于某个分组。 */}
            {open && projects.length === 0 && (
                <p className="mx-2 rounded-lg border border-dashed px-2 py-2 text-[11px] leading-relaxed text-muted-foreground">
                    还没有项目。点上面的 <Plus className="inline size-3" /> 从本机目录建一个。
                </p>
            )}

            {projects.map((project) => (
                // 每个项目一行组件：它自己算子任务、自己包回调。
                // 不这样做的话，下面那三个 `() => …` 每次块重渲都是新函数 —— 行上的
                // `React.memo` 因此永远视为 props 变了，一道都拦不住。
                <ProjectRow
                    key={project.id}
                    project={project}
                    rooms={rooms}
                    compact={!open}
                    collapsed={open && collapsed.has(project.id)}
                    onToggleCollapse={toggleCollapsed}
                    onCreateTask={host.onCreateTask}
                    onRequestDelete={host.onRequestDelete}
                />
            ))}
        </>
    );
}

/**
 * 一个项目（包含它下面未关闭的任务）。新建任务入口在项目行上常驻，不再只在空项目显示。
 *
 * `rooms` 整份传进来而不是传算好的 `tasks`：每次渲染新 filter 出来的数组会是一个
 * 新引用，`memo` 就失效了。这里 props 只跟「列表变了 / 展开态变了 / 回调变了」走。
 */
const ProjectRow = React.memo(function ProjectRow({
    project,
    rooms,
    compact,
    collapsed,
    onToggleCollapse,
    onCreateTask,
    onRequestDelete,
}: {
    project: Room;
    rooms: Room[];
    compact: boolean;
    /** 展开态下的「任务列表收起」（rail 不折叠，此时恒 false） */
    collapsed: boolean;
    onToggleCollapse: (projectId: string) => void;
    onCreateTask: (projectId: string) => void;
    onRequestDelete: (room: Room) => void;
}) {
    const { id } = project;
    // 树里只留未关闭、且**没被置顶**的任务（置顶的已挪到侧栏顶部那块，见 `visibleInProjectTree`）
    const tasks = rooms.filter((room) => room.data['projectId'] === id && visibleInProjectTree(room));
    // 项目行**不聚合**子任务的运行态（2026-11-25 用户报「空会话也有轮次中呼吸」）：
    // 项目是导航用的壳，自己没有会话；子行自己会亮，聚合只会让同一个状态在树上出现两次。
    // 行上的回调要 stable：`RoomRow` 是 `memo` 的，props 每轮都新的话等于没包
    const toggle = React.useCallback(() => onToggleCollapse(id), [onToggleCollapse, id]);
    const create = React.useCallback(() => onCreateTask(id), [onCreateTask, id]);
    // 收起态（rail）不折叠：那里是图标快切栏，藏起子项只会让人找不到
    const shownTasks = compact ? tasks : collapsed ? [] : tasks;
    return (
        <div className={compact ? 'mb-1' : 'mb-2'}>
            <RoomRow
                room={project}
                compact={compact}
                collapsed={!compact && collapsed}
                openTaskCount={tasks.length}
                onToggleCollapse={compact ? undefined : toggle}
                onCreateTask={create}
                onRequestDelete={onRequestDelete}
            />
            {/* 项目自己名下的 run（2026-12-05 起项目也能起工作流）。只在展开态画：
                收起态（rail）连任务都不列，子行更没地方摆。任务与项目的子行同级 ——
                它们都只回答一件事「这个容器跑过哪些 run」，不是新的一层层级。 */}
            {compact || collapsed ? null : (
                <WorkflowChildren owner={project} rooms={rooms} compact={compact} onRequestDelete={onRequestDelete} />
            )}
            {shownTasks.map((task) => (
                <div key={task.id} className={compact ? '' : 'ml-4'}>
                    <RoomRow room={task} compact={compact} onRequestDelete={onRequestDelete} />
                    {/* 任务下面挂的工作流（子节点），一次跑一个实例一行，最新的在上。
                        2026-12-05 曾摘掉过（「侧栏只放容器」），代价是工作流在导航上没有了入口 ——
                        用户 2026-12-06 要求挂回来（「现在太深了，很难用」）。
                        收起态不用再判：项目收起时 `shownTasks` 已经是空的，子行跟着一起藏。 */}
                    <WorkflowChildren
                        owner={task}
                        rooms={rooms}
                        compact={compact}
                        onRequestDelete={onRequestDelete}
                    />
                </div>
            ))}
        </div>
    );
});

export const projectsSource: NavSource = {
    id: 'core:projects',
    order: 10,
    render: (context) => <ProjectsBlock context={context} />,
};

/** 项目 id → 名字：历史任务是跨项目的（不挂在任何项目下），行上得自己写清楚属于哪个项目 */
export function projectNamesOf(rooms: Room[]): Map<string, string> {
    return new Map(rooms.filter((room) => room.type === 'project').map((project) => [project.id, roomTitle(project)]));
}
