// nav/projects.tsx —— 内建来源①：项目树（项目 → 它下面未关闭的任务）。
//
// 三块内建来源都长这样：导出一个 `NavSource`，注册在 `nav/index.ts`。它们和将来插件
// 贡献的来源**没有任何区别**（同一个 render 契约），所以这条路一直被走着 —— 插件那条
// 路才不会在某个改动里悄悄烂掉。

import { Plus } from 'lucide-react';
import * as React from 'react';

import { ChatRow } from '../components/ChatRow';
import { chatTitle, isPinned, visibleInTree, type Chat } from '../model';
import type { NavContext, NavSource } from '../nav';
import { useChats, useWorks } from '../store';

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
    const chats = useChats();
    const works = useWorks();
    const { open, host } = context;
    const allProjects = chats.filter((chat) => chat.type === 'project');
    // 批 11 / u43：置顶只对房生效 —— 被 pin 的项目行归置顶区（同一行不在两处重复）
    const projects = allProjects.filter((chat) => !isPinned(chat));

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
            {open && allProjects.length === 0 && (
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
                    chats={chats}
                    works={works}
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
 * `chats` 整份传进来而不是传算好的 `tasks`：每次渲染新 filter 出来的数组会是一个
 * 新引用，`memo` 就失效了。这里 props 只跟「列表变了 / 展开态变了 / 回调变了」走。
 */
const ProjectRow = React.memo(function ProjectRow({
    project,
    chats,
    works,
    compact,
    collapsed,
    onToggleCollapse,
    onCreateTask,
    onRequestDelete,
}: {
    project: Chat;
    chats: Chat[];
    /** 批 11 / u43：项目树下的「未关闭任务」= Work 行（来自 tasks.list，不在 chats 里） */
    works: Chat[];
    compact: boolean;
    /** 展开态下的「任务列表收起」（rail 不折叠，此时恒 false） */
    collapsed: boolean;
    onToggleCollapse: (projectId: string) => void;
    onCreateTask: (projectId: string) => void;
    onRequestDelete: (chat: Chat) => void;
}) {
    const { id } = project;
    // 树里只留未关闭的 Work（批 11 / u43：Work 的置顶语义退场 —— 不再有「置顶的挪走」这回事；
    // 旧数据带 pinnedAt 的 Work 也照常留在树里）
    const tasks = works.filter((work) => work.projectId === id && visibleInTree(work));
    // 项目行**不聚合**子任务的运行态（2026-11-25 用户报「空会话也有轮次中呼吸」）：
    // 项目是导航用的壳，自己没有会话；子行自己会亮，聚合只会让同一个状态在树上出现两次。
    // 行上的回调要 stable：`ChatRow` 是 `memo` 的，props 每轮都新的话等于没包
    const toggle = React.useCallback(() => onToggleCollapse(id), [onToggleCollapse, id]);
    const create = React.useCallback(() => onCreateTask(id), [onCreateTask, id]);
    // 委派归拢（lab 骨架）：被父任务派出的子任务挂到父行下面（缩进一级）。
    // 父任务不在当前树里（已关 / 置顶 / 不属于本项目）时当根显示，不能把任务藏丢。
    // rail（compact）不分组：那里是图标快切栏，叠两层缩进会把 56px 挤没。
    const taskIds = new Set(tasks.map((task) => task.id));
    const childrenOf = new Map<string, Chat[]>();
    const roots: Chat[] = [];
    for (const task of tasks) {
        const parent = task.delegatedBy;
        if (!compact && parent !== undefined && taskIds.has(parent)) {
            const list = childrenOf.get(parent);
            if (list === undefined) childrenOf.set(parent, [task]);
            else list.push(task);
        } else {
            roots.push(task);
        }
    }
    // 收起态（rail）不折叠：那里是图标快切栏，藏起子项只会让人找不到
    const shownRoots = compact ? roots : collapsed ? [] : roots;
    return (
        <div className={compact ? 'mb-1' : 'mb-2'}>
            <ChatRow
                chat={project}
                compact={compact}
                collapsed={!compact && collapsed}
                openTaskCount={tasks.length}
                onToggleCollapse={compact ? undefined : toggle}
                onCreateTask={create}
                onRequestDelete={onRequestDelete}
            />
            {shownRoots.map((task) => {
                const children = compact ? [] : (childrenOf.get(task.id) ?? []);
                return (
                    <React.Fragment key={task.id}>
                        <div className={compact ? '' : 'ml-4'}>
                            <ChatRow chat={task} compact={compact} onRequestDelete={onRequestDelete} />
                        </div>
                        {children.map((child) => (
                            <div key={child.id} className="ml-8">
                                <ChatRow chat={child} compact={compact} onRequestDelete={onRequestDelete} />
                            </div>
                        ))}
                    </React.Fragment>
                );
            })}
        </div>
    );
});

export const projectsSource: NavSource = {
    id: 'core:projects',
    render: (context) => <ProjectsBlock context={context} />,
};

/** 项目 id → 名字：历史任务是跨项目的（不挂在任何项目下），行上得自己写清楚属于哪个项目 */
export function projectNamesOf(chats: Chat[]): Map<string, string> {
    return new Map(chats.filter((chat) => chat.type === 'project').map((project) => [project.id, chatTitle(project)]));
}
