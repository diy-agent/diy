// nav/projects.tsx —— 内建来源①：bot 列表（批 15 / 新 Work 模型 UI：bot 行下不再挂 Work 子项）。
//
// 设计：
//   · 侧栏只列 bot（项目 / dir bot 房）—— Work 是 bot 的内部工作，不再作为导航树节点；
//   · bot 行下一条「蜂窝」：**一格 = 一个未归档的 Work**（u78；u83 改四态）—— 状态看该 Work 的
//     worker 租约（Work 级租约，u78）：
//       · 亮绿闪 = 现在在跑（active 租约；可点开 worker 会话）；
//       · 实心淡色（静态）= 已开工但当前停工（有租约历史 / worker session）；
//       · 空框 = 有任务未开工（没有任何租约记录）；
//       · closed 的 Work 不占格子（历史区已有入口）。
//     铺不下就自动换行（不截断）。
//   · 租约变更走项目房广播 `lease.changed`（u84）：收到即重拉 workerLeases.list；5s 轮询留作兜底。
//
// 三块内建来源都长这样：导出一个 `NavSource`，注册在 `nav/index.ts`。

import { Plus } from 'lucide-react';
import * as React from 'react';

import { ChatRow } from '../components/ChatRow';
import { chatTitle, isPinned, type Chat } from '../model';
import type { NavContext, NavSource } from '../nav';
import { diy, useChats, useWorks } from '../store';
import { useHoneyDensity } from './honeyDensity';

function ProjectsBlock({ context }: { context: NavContext }) {
    // 只订阅列表：别的房间来了一条消息（`lastActivity` 变了）时这个引用不变，
    // 块本身不重渲 —— 那一行的「最后活动」由行自己订阅。
    const chats = useChats();
    const works = useWorks();
    const { open, host } = context;
    // 拉 worker 租约（蜂窝状态 = 租约四态）：收到项目房广播 `lease.changed` / 重连 `ready` 时即时重拉；
    // 5s 轮询降为兜底（传输层没有 watch 的宿主 / 丢事件时靠它）
    const [leases, setLeases] = React.useState<LeaseLite[]>([]);
    const aliveRef = React.useRef(true);
    const load = React.useCallback((): void => {
        const api = (
            diy as unknown as {
                workerLeases?: { list: (i?: Record<string, unknown>) => Promise<{ leases: LeaseLite[] }> };
            }
        ).workerLeases;
        if (api === undefined) return;
        void api
            .list()
            .then((res) => {
                if (aliveRef.current) setLeases(res.leases ?? []);
            })
            .catch(() => {
                /* 拉不到就空：下一轮轮询 / 广播再试 */
            });
    }, []);
    React.useEffect(() => {
        aliveRef.current = true;
        return () => {
            aliveRef.current = false;
        };
    }, []);
    React.useEffect(() => {
        load();
        const timer = setInterval(load, 5000);
        return () => clearInterval(timer);
    }, [load]);
    const allProjects = chats.filter((chat) => chat.type === 'project');
    // 批 11 / u43：置顶只对房生效 —— 被 pin 的项目行归置顶区（同一行不在两处重复）
    const projects = allProjects.filter((chat) => !isPinned(chat));
    const projectIdsKey = projects.map((project) => project.id).join('\n');
    React.useEffect(() => {
        if (projectIdsKey === '') return;
        const offs: Array<() => void> = [];
        for (const projectId of projectIdsKey.split('\n')) {
            const off = diy.watch?.(projectId, (event) => {
                if (event.kind === 'lease.changed' || event.kind === 'ready') load();
            });
            if (typeof off === 'function') offs.push(off);
        }
        return () => {
            for (const off of offs) off();
        };
    }, [projectIdsKey, load]);

    return (
        <>
            {open && allProjects.length === 0 && (
                <p className="mx-2 rounded-lg border border-dashed px-2 py-2 text-[11px] leading-relaxed text-muted-foreground">
                    还没有项目。点上面的 <Plus className="inline size-3" /> 从本机目录建一个。
                </p>
            )}

            {projects.map((project) => (
                <ProjectRow
                    key={project.id}
                    project={project}
                    works={works}
                    leases={leases}
                    compact={!open}
                    onCreateTask={host.onCreateTask}
                    onRequestDelete={host.onRequestDelete}
                />
            ))}
        </>
    );
}

/**
 * 一格 = 一个未归档 Work（u83 四态里的三种画得出来的；closed 不画）：
 *   · run       亮绿闪 = 现在在跑（active 租约，可点开 worker 会话）
 *   · paused    实心淡色（静态）= 已开工但当前停工（有租约历史 / worker session）
 *   · unstarted 空框 = 有任务未开工（没有任何租约记录）
 */
type Cell = 'run' | 'paused' | 'unstarted';

export type LeaseLite = {
    id: string;
    workId?: string;
    workerBotId?: string;
    sessionId?: string;
    status?: string;
    fencingToken?: number;
};

/** 一格：`clickable` 只有「该 Work 有 active worker 租约 + 有 sessionId」才为 true（点开 worker 会话） */
type CellView = { workId: string; state: Cell; lease?: LeaseLite; label: string; clickable: boolean };

/** 蜂窝含义（title/aria-label 用一份，别两处各写） */
function honeyHint(count: number): string {
    return (
        `一格 = 一个未归档 Work（共 ${count} 个）：` +
        '亮绿闪=worker 在跑（可点开 worker 会话）｜淡实心=已开工、当前停工｜空框=未开工（还没派过 worker）｜已归档的不占格子'
    );
}

/**
 * 侧栏蜂窝（u78 一格 = 一个 Work；u83 改四态 + 只画 open）。
 *
 * 只画 `status !== 'closed'` 的 Work（closed 归历史区，不占格子）：
 *   · 有 active 租约 → run（可点开 worker 会话）；
 *   · 有该 Work 的租约历史（status 非 active）或存在 worker session → paused；
 *     （worker session 由 acquire 时建出、与租约 1:1，所以有租约记录即已投入过工作）
 *   · 没有任何租约记录 → unstarted（空框）。
 */
export function cellsOf(projectId: string, works: Chat[], leases: LeaseLite[]): CellView[] {
    const openWorks = works.filter((work) => work.projectId === projectId && work.status !== 'closed');
    const activeByWork = new Map<string, LeaseLite>();
    const workedBefore = new Set<string>();
    for (const lease of leases) {
        if (lease.workId === undefined) continue;
        if (lease.status === 'active') activeByWork.set(lease.workId, lease);
        else workedBefore.add(lease.workId);
    }
    const cells: CellView[] = [];
    for (const work of openWorks) {
        const title = chatTitle(work);
        const lease = activeByWork.get(work.id);
        if (lease !== undefined) {
            const clickable = lease.sessionId !== undefined && lease.sessionId !== '';
            cells.push({
                workId: work.id,
                state: 'run',
                lease,
                clickable,
                label: clickable
                    ? `${title} · worker 在跑（点开 worker 会话）`
                    : `${title} · worker 在跑（没有 session，不可点）`,
            });
        } else if (workedBefore.has(work.id)) {
            cells.push({ workId: work.id, state: 'paused', clickable: false, label: `${title}（已开工，当前停工）` });
        } else {
            cells.push({
                workId: work.id,
                state: 'unstarted',
                clickable: false,
                label: `${title}（未开工，还没有租约）`,
            });
        }
    }
    return cells;
}

const CELL_CLASS: Record<Cell, string> = {
    run: 'bg-emerald-500 animate-pulse',
    paused: 'bg-emerald-500/30',
    unstarted: 'border border-muted-foreground/50',
};

function Honeycomb({ cells, inline }: { cells: CellView[]; inline?: boolean }) {
    if (cells.length === 0) return null;
    const size = inline ? 'size-1.5' : 'size-2';
    const hint = honeyHint(cells.length);
    return (
        <div
            className={`flex shrink-0 flex-wrap items-center gap-1 ${inline ? '' : 'ml-8 mt-1'}`}
            data-honeycomb={inline ? 'inline' : 'below'}
            data-honey-count={cells.length}
            title={hint}
            aria-label={hint}
        >
            {cells.map((cell) => {
                // 可点（有 worker 会话）vs 不可点：环 + hover 环 + cursor-pointer 只给可点的
                const tone = cell.clickable
                    ? `${CELL_CLASS[cell.state]} cursor-pointer ring-1 ring-emerald-300/60 hover:ring-2 hover:ring-emerald-200`
                    : `${CELL_CLASS[cell.state]} cursor-default`;
                return (
                    <button
                        key={cell.workId}
                        type="button"
                        title={cell.label}
                        aria-label={cell.label}
                        aria-disabled={cell.clickable ? undefined : true}
                        tabIndex={cell.clickable ? 0 : -1}
                        data-honey-cell={cell.state}
                        data-honey-work={cell.workId}
                        data-honey-clickable={cell.clickable ? 'true' : 'false'}
                        className={`${size} rounded-xs ${tone}`}
                        onClick={(event) => {
                            event.stopPropagation();
                            if (cell.clickable && cell.lease !== undefined) {
                                window.dispatchEvent(new CustomEvent('diy:open-worker', { detail: cell.lease }));
                            }
                        }}
                    />
                );
            })}
        </div>
    );
}

/**
 * 一个 bot 行（+ 它的一条蜂窝状态）。
 *
 * 不再渲染 Work 子行（批 15）：Work 从 bot 页（右栏 Work 面板 / 上浮流）进入。
 */
const ProjectRow = React.memo(function ProjectRow({
    project,
    works,
    leases,
    compact,
    onCreateTask,
    onRequestDelete,
}: {
    project: Chat;
    /** 批 15：只用来算蜂窝状态，不再当导航子行渲染 */
    works: Chat[];
    leases: LeaseLite[];
    compact: boolean;
    onCreateTask: (projectId: string) => void;
    onRequestDelete: (chat: Chat) => void;
}) {
    const { id } = project;
    const cells = React.useMemo(() => cellsOf(id, works, leases), [id, works, leases]);
    const density = useHoneyDensity();
    const create = React.useCallback(() => onCreateTask(id), [onCreateTask, id]);
    const oneLine = density === 'one-line';
    return (
        <div className={compact ? 'mb-1' : 'mb-2'}>
            <ChatRow
                chat={project}
                compact={compact}
                onCreateTask={create}
                onRequestDelete={onRequestDelete}
                trailing={oneLine && !compact ? <Honeycomb cells={cells} inline /> : undefined}
            />
            {compact || oneLine ? null : <Honeycomb cells={cells} />}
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
