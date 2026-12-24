// nav/history.tsx —— 内建来源②：已关闭的任务（跨项目的「回头看看」区）。

import { Archive, ChevronDown, ChevronRight, RotateCcw } from 'lucide-react';
import * as React from 'react';

import { formatAddress, chatAddressOf } from '../address';
import { isPlainLeftClick } from '../components/link';
import { StatusGlyph } from '../components/ChatName';
import {
    closedAtOf,
    closedTasksOf,
    formatClosedAgo,
    formatClosedAtAbsolute,
    formatClock,
    formatCompactAgo,
    chatTitle,
    historyRowsOf,
    taskNumberOf,
    type Chat,
} from '../model';
import type { NavContext, NavSource } from '../nav';
import { actions, useBrokenOf, useIsCurrentChat, useLastActivityOf, useChats, useRunningOf } from '../store';
import { projectNamesOf } from './projects';
import { onLocateTask } from '../requirementLocate';
import { Button } from '@diy-agent/ui-shadcn';

/** 历史任务区展开状态：默认展开（用户要的是“方便回头看”，默认收起等于又藏起来了） */
const HISTORY_OPEN_KEY = 'entity-chat:history-open';

function loadHistoryOpen(): boolean {
    try {
        return localStorage.getItem(HISTORY_OPEN_KEY) !== 'closed';
    } catch {
        return true;
    }
}

/**
 * 历史任务（已关闭）的一行：状态图标 + 名字 + 所属项目 tag。
 *
 * 为什么要有项目 tag：这张表是**跨项目**的（历史任务不挂在某个项目下面，否则
 * 每个项目都得为了“翻旧账”多长一截，而项目树本身是用来干活的）。跨项目列表里
 * 两个项目下都叫「修个 bug」的任务光看名字分不清，所以项目名必须在行上。
 *
 * 行尾有一颗**显式**的「打开」按钮（用户 2026-11-24）：以前只有「点状态图标」这一条隐含路径，
 * 同一颗图标既表示状态又当开关，没人能看见“能点”。状态图标现在只画形状。
 *
 * 行尾是**关闭时刻**，不是最后活动：这张表按 `closedAt` 倒序（`closedTasksOf`），
 * 显示别的字段会让列表的时间不单调（3h、2d、5h…），看着像没排序。最后活动放悬停 ——
 * 「关了之后又说过话」是个值得知道的例外，但它不该占这一列。
 */
function HistoryRowView({ chat, projectName }: { chat: Chat; projectName?: string }) {
    // 跟 `ChatRow` 一样：只拿一个布尔，只有高亮翻转的那两行会重渲
    const active = useIsCurrentChat(chat.id);
    const closedAt = closedAtOf(chat);
    const activityAt = useLastActivityOf(chat.id);
    const running = useRunningOf(chat.id) > 0;
    /** 被委派的子任务：生命期随父 —— 不在历史行上给单独的「重新打开」入口 */
    const delegatedChild = chat.delegatedBy !== undefined;
    /** 任务编号（非 task / 没编号 = undefined）：与项目树的行同一个字段、同一套显示规则 */
    const number = taskNumberOf(chat);
    // 已关闭的任务一样可能「上一轮出错」：三处（项目树 / 历史 / 三级表格）读同一份
    // 服务端投影，别只在前两处画红色、把这里落下
    const broken = useBrokenOf(chat.id);
    const detail: string[] = [];
    if (broken > 0) detail.push(`${broken} 个成员上一轮出错`);
    if (closedAt !== undefined) {
        const absolute = formatClosedAtAbsolute(closedAt);
        const ago = formatClosedAgo(closedAt, Date.now());
        detail.push(`关闭于 ${absolute ?? ''}${ago === undefined ? '' : `（${ago}）`}`);
    }
    if (activityAt !== undefined) detail.push(`最后活动 ${formatCompactAgo(activityAt, Date.now())}`);
    /*
     * 正文里的 `##23` 点一下 → 侧栏这一行滚到可见并闪一圈（2026-12-12 用户：
     * 「导航树导航到任务，和需求一样框选即可，不需要改变当前页面」）。
     */
    React.useEffect(() => {
        return onLocateTask((target) => {
            const row = document.querySelector<HTMLElement>(`[data-task-number="${CSS.escape(target)}"]`);
            if (row === null) return;
            row.scrollIntoView({ block: 'center', behavior: 'smooth' });
            row.classList.add('ring-2', 'ring-amber-400');
            window.setTimeout(() => row.classList.remove('ring-2', 'ring-amber-400'), 1600);
        });
    }, []);
    return (
        <div
            data-task-number={number === undefined ? undefined : String(number)}
            className={`group flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-sm ${
                active
                    ? 'bg-primary/20 font-medium text-sidebar-accent-foreground ring-1 ring-primary/40'
                    : 'text-sidebar-foreground/70 hover:bg-sidebar-accent/60'
            }`}
        >
            <StatusGlyph chat={chat} iconClass="size-3.5" running={running} broken={broken > 0} />
            {/* 任务编号（@14）：与项目树的任务行同一位置、同一样式 —— 编号是这一行除了标题
                之外唯一的**身份**（标题会重名 / 被改），翻旧账时靠它认人（用户 2026-12-09）。 */}
            {number !== undefined && (
                <span className="shrink-0 text-xs tabular-nums text-sidebar-foreground/70">@{number}</span>
            )}
            <a
                href={formatAddress(chatAddressOf(chat))}
                onClick={(event) => {
                    if (!isPlainLeftClick(event)) return;
                    event.preventDefault();
                    actions.select(chat.id);
                }}
                title={`${number === undefined ? '' : `@${String(number)} `}${projectName === undefined ? '' : `@${projectName} / `}${chatTitle(chat)}`}
                // 房间名是**列表主标题**，用主文本色（官方：muted-foreground 是辅助信息，不用于主标题）——
                // 之前用 muted-foreground 白底只有 4.6:1 且小字，看着费劲（用户反馈对比度不够）。
                className="min-w-0 flex-1 truncate text-left text-sidebar-accent-foreground"
            >
                {chatTitle(chat)}
            </a>
            {projectName !== undefined && (
                <span
                    title={`项目：@${projectName}`}
                    className="max-w-[45%] shrink-0 truncate rounded border px-1.5 text-xs text-sidebar-foreground/70"
                >
                    @{projectName}
                </span>
            )}
            {/* 重新打开：历史行上唯一的常驻动作（另一颗「删除」在 hover 之外没有入口，
                本区本来就不提供删除 —— 要删先去项目树里打开它）。 */}
            {!delegatedChild && (
                <Button
                    variant="ghost"
                    size="icon-xs"
                    onClick={(event) => {
                        event.stopPropagation();
                        void actions.setChatStatus(chat.id, 'open');
                    }}
                    title="重新打开这个任务（回到它所属项目的树里）"
                    aria-label="打开任务"
                    className="shrink-0 text-muted-foreground"
                >
                    <RotateCcw className="size-3.5" />
                </Button>
            )}
            {/* 只有一个时间单元（256px 侧栏里名字 + 项目 tag 已经占满一行）：
                显示关闭时刻（= 排序键，**绝对时间**），相对写法放悬停。
                没有 closedAt 的老数据是「—」。 */}
            <span
                title={detail.length === 0 ? '没有关闭时刻（老数据）' : detail.join('\n')}
                className="shrink-0 text-xs tabular-nums text-sidebar-foreground/60"
            >
                {formatClock(closedAt, Date.now()) ?? '—'}
            </span>
        </div>
    );
}

function HistoryBlock({ context }: { context: NavContext }) {
    // 只订阅列表：某个任务来了消息（`lastActivity` 变了）不该让整张历史表重铺
    const chats = useChats();
    const [historyOpen, setHistoryOpen] = React.useState(loadHistoryOpen);
    const toggleHistory = React.useCallback(() => {
        setHistoryOpen((current) => {
            const next = !current;
            try {
                localStorage.setItem(HISTORY_OPEN_KEY, next ? 'open' : 'closed');
            } catch {
                /* 存储不可用：本次运行仍然生效 */
            }
            return next;
        });
    }, []);

    const closedTasks = closedTasksOf(chats);
    if (closedTasks.length === 0) return null;
    const { open } = context;
    const projectNames = projectNamesOf(chats);
    // 已关闭的委派子任务缩进挂在父任务行下（不各自散成根行；父不在历史区时兜底当根）
    const historyRows = historyRowsOf(chats);

    return (
        // 历史任务：已关闭的任务从项目树里收起（用户：closed 的藏起来），但“看不见”不等于“没了”
        // —— 它们就在这里，按关闭时间倒序，行上带项目 tag。
        // 2026-12-22（u10 用户）：历史区用另一层底色 + 边框圈起来，与上面「在用的任务」隔开。
        <div
            className={open ? 'mt-2 rounded-lg border border-sidebar-border bg-sidebar-accent/60 p-1' : 'mt-1'}
            data-sidebar-history
        >
            {open ? (
                <Button
                    variant="ghost"
                    size="xs"
                    onClick={toggleHistory}
                    title={historyOpen ? '收起历史任务' : `展开历史任务（${closedTasks.length}）`}
                    aria-expanded={historyOpen}
                    // 分组折叠标题**不是选中项**：它默认就是展开的（方便回头看的默认值），
                    // 而 ghost Button 自带 `aria-expanded:bg-muted aria-expanded:text-foreground`，
                    // 于是它永久套着选中行底色 → 用户看到「历史任务默认就像选中态」（2026-11-28）。
                    // 用 aria-expanded:bg-transparent 把底色盖掉：展开与否只驱动箭头方向，不驱动底色。
                    className="h-auto w-full justify-start gap-2 px-2 py-1 text-xs tracking-wide text-sidebar-foreground/70 aria-expanded:bg-transparent aria-expanded:text-sidebar-foreground/70 hover:bg-sidebar-accent/60 hover:text-sidebar-foreground"
                >
                    {historyOpen ? (
                        <ChevronDown className="size-3 shrink-0" />
                    ) : (
                        <ChevronRight className="size-3 shrink-0" />
                    )}
                    <Archive className="size-3.5 shrink-0" />
                    历史任务
                    <span className="ml-auto rounded-full border px-1.5 text-xs tabular-nums">
                        {closedTasks.length}
                    </span>
                </Button>
            ) : (
                <Button
                    variant="ghost"
                    size="sm"
                    onClick={context.host.onExpandSidebar}
                    title={`历史任务（${closedTasks.length}）—— 点开展开侧栏`}
                    aria-label={`历史任务（${closedTasks.length}）`}
                    className="w-full justify-center py-2 text-muted-foreground"
                >
                    <Archive className="size-4" />
                </Button>
            )}
            {open && historyOpen && (
                <div className="mt-0.5 max-h-72 overflow-y-auto">
                    {historyRows.map(({ chat: task, depth }) => {
                        const projectId = task.projectId;
                        const row = (
                            <HistoryRow
                                key={task.id}
                                chat={task}
                                projectName={typeof projectId === 'string' ? projectNames.get(projectId) : undefined}
                            />
                        );
                        if (depth === 0) return row;
                        return (
                            <div key={task.id} className={depth === 1 ? 'ml-4' : 'ml-8'}>
                                {row}
                            </div>
                        );
                    })}
                </div>
            )}
        </div>
    );
}

/**
 * 行本身 `memo`：传进来的两个 props（房间对象、项目名字符串）都是稳定引用，
 * 所以父级重渲时这一行不会跟着进 render。
 */
const HistoryRow = React.memo(HistoryRowView);

export const historySource: NavSource = {
    id: 'core:history',
    render: (context) => <HistoryBlock context={context} />,
};
