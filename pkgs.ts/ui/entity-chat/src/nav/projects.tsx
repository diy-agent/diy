// nav/projects.tsx —— 内建来源①：bot 列表（批 15 / 新 Work 模型 UI：bot 行下不再挂 Work 子项）。
//
// 设计（lab 骨架）：
//   · 侧栏只列 bot（项目 / dir bot 房）—— Work 是 bot 的内部工作，不再作为导航树节点；
//   · bot 行下一条 6 格「蜂窝」表示内部工作状态（先按 works 状态近似：open → wait，closed → done；
//     有在跑成员 → 第一格 run。后续接 workerLeases / 待我处理精确状态）。
//
// 三块内建来源都长这样：导出一个 `NavSource`，注册在 `nav/index.ts`。

import { Plus } from 'lucide-react';
import * as React from 'react';

import { ChatRow } from '../components/ChatRow';
import { chatTitle, isPinned, type Chat } from '../model';
import type { NavContext, NavSource } from '../nav';
import { diy, useChats, usePendingAskOf, useRunningOf, useWorks } from '../store';
import { useHoneyDensity } from './honeyDensity';

function ProjectsBlock({ context }: { context: NavContext }) {
    // 只订阅列表：别的房间来了一条消息（`lastActivity` 变了）时这个引用不变，
    // 块本身不重渲 —— 那一行的「最后活动」由行自己订阅。
    const chats = useChats();
    const works = useWorks();
    const { open, host } = context;
    // 批 15 / lab：拉 worker 租约（蜂窝点亮 = 有 active worker）；每 5s 刷
    const [leases, setLeases] = React.useState<LeaseLite[]>([]);
    React.useEffect(() => {
        const api = (
            diy as unknown as {
                workerLeases?: { list: (i?: Record<string, unknown>) => Promise<{ leases: LeaseLite[] }> };
            }
        ).workerLeases;
        if (api === undefined) return;
        let alive = true;
        const load = (): void => {
            void api
                .list()
                .then((res) => {
                    if (alive) setLeases(res.leases ?? []);
                })
                .catch(() => {
                    /* lab：拉不到就空 */
                });
        };
        load();
        const timer = setInterval(load, 5000);
        return () => {
            alive = false;
            clearInterval(timer);
        };
    }, []);
    const allProjects = chats.filter((chat) => chat.type === 'project');
    // 批 11 / u43：置顶只对房生效 —— 被 pin 的项目行归置顶区（同一行不在两处重复）
    const projects = allProjects.filter((chat) => !isPinned(chat));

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

/** 蜂窝格状态（lab 骨架：先按 works / 房间在跑 近似；正式版接 worker 租约 + 待我处理） */
type Cell = 'run' | 'wait' | 'done' | 'idle';

export type LeaseLite = {
    id: string;
    workId?: string;
    /** null = 整 Work 租约（u78） */
    workitemId?: string | null;
    workerBotId?: string;
    sessionId?: string;
    status?: string;
    fencingToken?: number;
};

/** 一格：`clickable` 只有「有活跃 worker 租约 + 有 sessionId」才为 true（点开 worker 会话） */
type CellView = { state: Cell; lease?: LeaseLite; label: string; clickable: boolean };

/** 蜂窝固定槽位数（状态灯位数 —— 不是「最多 6 个子 bot」；更多项截断成 `+N`） */
const HONEY_SLOTS = 6;

/** 蜂窝含义（title/aria-label 用一份，别两处各写） */
const HONEY_HINT =
    `状态灯（固定 ${HONEY_SLOTS} 格槽位，不是最多 ${HONEY_SLOTS} 个子 bot）：` +
    '亮绿闪=worker 在跑（可点开 worker 会话）｜淡绿闪=房间在跑（不可点）｜黄=待处理/待答｜空心=已结束｜灰=空位';

/** 侧栏蜂窝：有 active worker 租约的 Work → run（点亮，可点开 worker 会话）；open Work → wait；closed → done */
function cellsOf(projectId: string, works: Chat[], running: number, pending: number, leases: LeaseLite[]): CellView[] {
    const mine = works.filter((work) => work.projectId === projectId);
    const openWorks = mine.filter((work) => work.status !== 'closed');
    const closedWorks = mine.filter((work) => work.status === 'closed');
    const activeByWork = new Map<string, LeaseLite>();
    for (const lease of leases) {
        if (lease.status === 'active' && lease.workId !== undefined) activeByWork.set(lease.workId, lease);
    }
    const cells: CellView[] = [];
    for (const work of openWorks) {
        const lease = activeByWork.get(work.id);
        if (lease !== undefined) {
            const clickable = lease.sessionId !== undefined && lease.sessionId !== '';
            const whole = lease.workitemId === null || lease.workitemId === undefined;
            const what = whole ? 'worker 在跑（整 Work）' : 'worker 在跑';
            cells.push({
                state: 'run',
                lease,
                clickable,
                label: clickable
                    ? `${what}：${chatTitle(work)}（点开 worker 会话）`
                    : `${what}：${chatTitle(work)}（没有 session，不可点）`,
            });
        } else {
            cells.push({ state: 'wait', clickable: false, label: `${chatTitle(work)}（待处理，无 worker 不可点）` });
        }
    }
    if (running > 0) {
        cells.push({ state: 'run', clickable: false, label: '房间在跑（没有 worker 租约，不可点）' });
    }
    if (pending > 0) cells.push({ state: 'wait', clickable: false, label: '有待答提问（不可点）' });
    for (const work of closedWorks) {
        cells.push({ state: 'done', clickable: false, label: `${chatTitle(work)}（已结束）` });
    }
    while (cells.length < HONEY_SLOTS) {
        cells.push({ state: 'idle', clickable: false, label: '空位（固定 6 格槽位之一）' });
    }
    return cells;
}

const CELL_CLASS: Record<Cell, string> = {
    run: 'bg-emerald-500 animate-pulse',
    wait: 'bg-amber-400',
    done: 'border border-muted-foreground/50',
    idle: 'bg-muted-foreground/20',
};

function Honeycomb({ cells, inline }: { cells: CellView[]; inline?: boolean }) {
    const size = inline ? 'size-1.5' : 'size-2';
    const shown = cells.slice(0, HONEY_SLOTS);
    const overflow = cells.length - shown.length;
    const hint =
        overflow > 0
            ? `${HONEY_HINT}；共 ${cells.length} 项，只画前 ${HONEY_SLOTS} 格（还有 ${overflow} 项没画）`
            : HONEY_HINT;
    return (
        <div
            className={`flex shrink-0 items-center gap-1 ${inline ? '' : 'ml-8 mt-1'}`}
            data-honeycomb={inline ? 'inline' : 'below'}
            data-honey-count={cells.length}
            title={hint}
            aria-label={hint}
        >
            {shown.map((cell, index) => {
                // 可点（有 worker 会话）vs 不可点：环 + hover 环 + cursor-pointer 只是可点的，淡绿/无环是不可点的
                const tone = cell.clickable
                    ? `${CELL_CLASS[cell.state]} cursor-pointer ring-1 ring-emerald-300/60 hover:ring-2 hover:ring-emerald-200`
                    : cell.state === 'run'
                      ? 'bg-emerald-500/35 animate-pulse cursor-default'
                      : `${CELL_CLASS[cell.state]} cursor-default`;
                return (
                    <button
                        key={index}
                        type="button"
                        title={cell.label}
                        aria-label={cell.label}
                        aria-disabled={cell.clickable ? undefined : true}
                        tabIndex={cell.clickable ? 0 : -1}
                        data-honey-cell={cell.state}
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
            {overflow > 0 ? (
                <span
                    className="ml-0.5 shrink-0 text-xs leading-none text-muted-foreground"
                    data-honey-overflow={overflow}
                    title={`还有 ${overflow} 项没画（共 ${cells.length} 项；蜂窝固定 ${HONEY_SLOTS} 格槽位）`}
                >
                    +{overflow}
                </span>
            ) : null}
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
    const running = useRunningOf(id);
    const pending = usePendingAskOf(id);
    const cells = React.useMemo(
        () => cellsOf(id, works, running, pending, leases),
        [id, works, running, pending, leases],
    );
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
