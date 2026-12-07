// RoomRow.tsx —— 侧栏里一行容器（项目 / 任务 / 未归属的其它类型）。
//
// 从 Sidebar.tsx 搬出来是因为它现在被**三个**导航来源共用（项目树 / 历史 / 未归属），
// 留在壳里会让壳重新认识 room 这个概念；壳只知道「有几个来源、按 order 渲染」。

import {
    Hourglass,
    CheckCircle2,
    ChevronDown,
    ChevronRight,
    HelpCircle,
    ListPlus,
    Pencil,
    PenLine,
    Pin,
    PinOff,
    RotateCcw,
    Trash2,
} from 'lucide-react';
import * as React from 'react';

import { entityAddressOf, formatAddress, roomAddressOf } from '../address';
import { useHasDraft } from '../drafts';
import {
    formatActivityAgo,
    formatAtAbsolute,
    isPinned,
    roomTitle,
    taskNumberOf,
    taskStatusOf,
    workflowStageText,
    workflowStateText,
    type Room,
} from '../model';
import { Button } from '@diy-agent/ui-shadcn';

import { pendingAskHintOf } from '../pendingAsk';
import {
    actions,
    navigate,
    useIsCurrentRoom,
    useLastActivityOf,
    usePendingAskOf,
    usePendingAskTitlesOf,
    useQueuedOf,
    useBrokenOf,
    useRooms,
    useRunningOf,
    useUnreadOf,
} from '../store';
import { isPlainLeftClick } from './link';
/**
 * 房间状态全部按 **DESIGN.md §6.5「信息的三个层级」** 摆位：聊天窗口是来源、侧栏是就近索引、
 * 标题栏是全局总量。改这一行之前先读那一节（表里写了每个事实该出现在哪、以及为什么有些格子
 * 是空的）。
 *
 * 这一行要记住的三条：
 * 1. **一个形状只说一件事**：`queued` 是灰**沙漏**（排队，还没轮到），`running` 是绿点呼吸
 *    （真在跑）。曾经排队也用转圈，与「在跑」同形，用户以为是同一件事（2026-11-26 报）。
 * 2. **行底色只表「当前在看哪一行」**：运行态不碰底色（否则一列里看着都像选中）。
 * 3. **系统状态不抢「要你动手」的位置**：红只留给出错。
 */

import { LIST_ROW_BASE } from './ListRow';
import { MenuButton } from './Menu';
import { EditableName, StatusGlyph } from './RoomName';

// 行尾的低频动作收进 `MenuButton`（components/Menu.tsx，与房间头 kebab 共用）。
//
// 2026-11-26 用户裁：**这些按钮改成 hover 才现身**。之前是常驻的，结果在一列固定宽度的
// 侧栏里，按钮占掉的横向空间比标题自己还多 —— 标题被 truncate 得只剩几个字。
//
// 2026-11-27 补一刀：一开始写的是 `opacity-0 group-hover:opacity-100` —— **那只改透明度，
// 不改布局**，按钮仍然占着那一列宽度，用户说「没有缓解挤占文字空间」。改成 `hidden` /
// `group-hover:inline-flex`（display 切换），静置时宽度才真正还给标题。
// 代价是 hover 那一刻标题会收窄几个字（truncate 重新计算），用户接受了这个抖动。
// 键盘可达性靠 `focus-visible` / `focus-within` 兜住（Tab 到它时一样会显形）。

// 行的外框刻度（px-2 py-1 / rounded-lg / gap-2）与「目标」列表共用 `ListRow` 的常量 ——
// 用户 2026-11-27：「目标与外部任务的显示形式是否需要同构」。这一行不再自己写一份刻度。

export interface RoomRowProps {
    room: Room;
    compact: boolean;
    /** 项目行：任务列表是否收起（只有项目有）；收起时行尾显示未关闭任务数 */
    collapsed?: boolean;
    openTaskCount?: number;
    onToggleCollapse?: () => void;
    onCreateTask?: () => void;
    onRequestDelete: (room: Room) => void;
    /**
     * 行上附带的一小段归属文字（现在只有「置顶」区传项目名）。
     *
     * 置顶的任务从项目树里**挪了出来**（去重），跨项目列表里两个项目下都叫「修个 bug」
     * 的任务光看名字分不清 —— 归属只能写在行上。与历史区的项目 tag 同一个样式、同一个理由。
     */
    tag?: string;
}

/**
 * 行的本体（未包 `memo`）。
 *
 * 单独导出只是为了能被替换成一个**计数**版本做渲染粒度测试（`tests/rerender.test.tsx`）：
 * 包装如果再套一层 `memo(RoomRow)`，行的内层渲染就数不到了 —— 量到的永远是“父级穿透”
 * 那一半，而真正要证的恰恰是「这一行自己该不该进 render」。
 */
/**
 * 点一行去哪。
 *
 * 工作流 room 的落点是**它宿主容器的那一页 + 子位置**（2026-12-06 用户：「工作流的 URL 仍然独立，
 * 但需要定位到任务 page 并打开并聚焦工作流 view 的对应工作流」）—— 也就是
 * `/task/<id>/workflow/<runId>`，到了那边由页面自己把「工作流」view 打开、把中间 viewset
 * 切到这条 run 的对话。以前是跳到独立的 `/workflow/:runId` 页，代价是一进去就离开了任务
 * （看不到任务的对话和别的 run，也没法在同一个骨架里对照）。
 *
 * 要拼出那个地址需要 rooms 列表（宿主那一行），所以在调用处传进来。
 */
function openRoom(room: Room, rooms: Room[]): void {
    if (room.type === 'workflow') {
        const runId = typeof room.data['runId'] === 'string' ? room.data['runId'] : '';
        if (runId !== '') {
            navigate(entityAddressOf(room, rooms));
            return;
        }
    }
    actions.select(room.id);
}

export function RoomRowView({
    room,
    compact,
    collapsed = false,
    openTaskCount,
    onToggleCollapse,
    onCreateTask,
    onRequestDelete,
    tag,
}: RoomRowProps) {
    // 细粒度订阅：这一行只关心「是不是当前那一行」「自己的草稿 / 待答提问 / 最后活动」。
    // 用 `useStore()` 拿整份快照的话，别的房间来了消息、一条错误冒出来，整张侧栏都重渲。
    //
    // 拿到的每个快照都是**单值**（一个布尔 / 一个数字 / 一个毫秒数）：`emit` 之后 React 用
    // `Object.is` 比，没变就不重渲这一行。再配上外层的 `React.memo`，父级（`App` / `Sidebar`
    // / 三个 nav 块）重渲的时候，只要 props 和这些值都没变，这一行连 render 都不会进来。
    const active = useIsCurrentRoom(room.id);
    // 行上两个标记，两件事：
    //   ✎ = 这里有**没发出去的字**（发言框 / 对话框草稿；提问填了一半不算，那有自己的卡片）
    //   ? = 这里有**提问在等你答**（服务端投影 + 当前房间的会话流，答完立刻灭）
    // 别合并成一个：一个是「我欠它一句」，一个是「它等我一句」，混着显示说不清是谁的事。
    const hasDraft = useHasDraft(room.id);
    const pendingAsk = usePendingAskOf(room.id);
    // `?` 的 tooltip 带上题干：只说「2 个提问等你回答」，进房间还得自己翻（用户报过这条）
    const askTitles = usePendingAskTitlesOf(room.id);
    const askHint = pendingAskHintOf(pendingAsk, askTitles);
    // 最后活动（这个容器里最后一条消息的时刻；服务端投影，见 store.tsx 的 lastActivity）。
    // 项目行不显示：项目不是干活的容器，它“活动不活动”是下面那堆任务的事 —— 每行都
    // 挂一个「—」只会多一列噪音。
    const activityAt = useLastActivityOf(room.id);
    const activityAgo = formatActivityAgo(activityAt);
    // 这个容器此刻在跑几个人（全实例活动流；别的房间起停不重渲这一行）。
    // 只画在**状态图标上**（呼吸点），**不动行的底色**：底色是「当前在看哪一行」的唯一
    // 标记，两者共用一种底色时，一列里会有好几行看着都像被选中（2026-11-25 用户报
    //「选中状态错乱」）。
    //
    // **项目也算**（2026-11-26 用户：「项目也是 bot，也需要有和任务一样的状态图标信息」）：
    // 项目房间自己就有 bot、有自己的轮次（`proj:diy` 实测 131 轮），所以「在跑 / 上一轮
    // 出错 / 排队」对项目同样成立。注意这与 2026-11-25 那条决定不矛盾：那条否掉的是
    // **聚合子任务**的运行态（子行自己会亮，同一个状态在树上出现两次，还被读成“项目在跑”）；
    // 这里只看这个项目房间自己的状态。
    const isProject = room.type === 'project';
    /**
     * 工作流 room：它是**任务下面的一行**（见 `nav/children.tsx`），不是与任务并列的容器。
     * 行上的东西因此要按「一次运行」说话：名字固定「工作流」（目标名在父行上，不重复），
     * 行尾说状态（运行中 / 已暂停 / 已完成 / 已中止）。
     */
    const isWorkflow = room.type === 'workflow';
    const isTask = room.type === 'task';
    /**
     * 工作流行要说的三件事（2026-12-06 用户：「workflow room 的状态也要提示出来，
     * 和任务的提示类似，要完整提示」）：
     *   · `workflowStateLabel` —— 一句话状态（`pending` 时换成原因：「等你处理」/「这一步失败了」…）；
     *   · `workflowStage` —— 跑到第几段 / 共几段 + 段名（`2/6 · 评审`）；
     *   · `workflowAgo` —— 多久没动了（下面那颗时间走的是通用的 `activityAgo`，同一个源）。
     * 三个都**只进 `title`**（悬停看全文）：导航行不再挂状态胶囊（2026-12-06 用户第二条），
     * 行内只留「错误 / 未读 / ask 等」这些要人管的核心标记，与任务行同构。
     */
    const workflowStateLabel = workflowStateText(room);
    const workflowStage = workflowStageText(room);
    const running = useRunningOf(room.id) > 0;
    /**
     * 排队中的投递（含重启后的待续跑）。与 `running` 同一个口径：项目房间自己的投递也算。
     */
    const queued = useQueuedOf(room.id);
    /**
     * 未读条数（打开即算读，见 `useMarkRoomRead`）。
     *
     * 它和 `?`（等你回答）是两件事：那个是“卡在你这”，这个是“有结果了、去看看吧” ——
     * 所以用蓝点而不是天蓝的 ?，也不进标题栏那颗红点。
     */
    const unread = useUnreadOf(room.id);
    /** 上一轮出错的成员数：图标变红（与三级表格同一份事实，见 `StatusGlyph` 的 `broken`） */
    const broken = useBrokenOf(room.id);
    const [renaming, setRenaming] = React.useState(false);
    /**
     * 任务当前是 open（行尾显「关闭」还是「打开」—— 状态只有这一个判据）。
     *
     * 判据从 `!isProject` 收到 `isTask`：open / closed 是**任务**的两态，项目和
     * 工作流 room 都没有这件事（`model.ts::isClosed` 早就是这个口径）—— 以前给工作流行
     * 画了「关闭」按钮，点了会把 `data.status` 写成 closed，而它根本不是任务状态。
     */
    const openTask = isTask && taskStatusOf(room) === 'open';
    /** 置顶中（`data.pinnedAt` 有效）：行尾那颗按钮据此显示 📌 / 📌̸（`Pin` / `PinOff`） */
    const pinned = isTask && isPinned(room);
    /** 任务编号（非 task / 没编号 = undefined）。提出来是为了 narrow 后直接用 */
    const number = taskNumberOf(room);
    // 真地址：中键新标签页 / 右键复制链接由浏览器提供，别再拿 onClick 假装。
    //
    // 工作流 room 现在是**宿主容器的子 URL**（`/task/<id>/workflow/<runId>`，见 `entityAddressOf`）：
    // 点一条 run 应该回到任务页并聚焦它，而不是离开任务页去一个独立的 `/workflow/<id>`。
    // 要拼出那个地址就得知道 rooms 列表（宿主那一行），所以行内订阅一次列表 ——
    // 它只在列表真变时换引用，不会因为「别的房间来了一条消息」重渲这一行。
    //
    // **只有工作流行走实体地址**：其余行保持 `/room/<id>` 的老写法。它们是同一处位置，
    // 换写法会牵动一批断言与「复制出去的链接」形态 —— 那是另一个决定，不夹在这条需求里做。
    const rooms = useRooms();
    const href = isWorkflow ? formatAddress(entityAddressOf(room, rooms)) : formatAddress(roomAddressOf(room));
    /**
     * 工作流行的悬停全文：状态 + 阶段 + 验收进度 + 打回次数。
     *
     * 与任务行的悬停同一个用途（「完整提示」）：任务说「几个成员出错 / 在跑 / 排队 / 未读」，
     * 工作流该说的是**这次跑到哪、卡在等谁** —— 它没有 bot 席位那一套，硬套任务的字段只会胡写。
     */
    const workflowTitleSuffix = isWorkflow
        ? [
              workflowStateLabel === undefined ? '' : `（${workflowStateLabel}）`,
              workflowStage === undefined ? '' : `（${workflowStage}）`,
              (() => {
                  const total = room.data['acceptanceTotal'];
                  const done = room.data['acceptanceDone'];
                  return typeof total === 'number' && total > 0
                      ? `（验收 ${String(typeof done === 'number' ? done : 0)}/${String(total)}）`
                      : '';
              })(),
              (() => {
                  const round = room.data['round'];
                  return typeof round === 'number' && round > 0 ? `（打回 ${String(round)} 次）` : '';
              })(),
              room.data['gear'] === 'manual' ? '（干预中：bot 不会自己推进）' : '',
          ].join('')
        : '';

    // 收起态（rail 56px）：**只留一个图标**。形状 = 容器种类（任务 open/closed，项目 =
    // 文件夹），状态装饰（出错红 / 在跑呼吸）两种容器一样有。行本身是链接，所以状态只能
    // 画成无交互的形状（StatusGlyph）—— `<a>` 里再嵌一个能点的 button 就是非法嵌套。
    if (compact) {
        return (
            <a
                href={href}
                onClick={(event) => {
                    if (!isPlainLeftClick(event)) return;
                    event.preventDefault();
                    openRoom(room, rooms);
                }}
                title={`${room.type}：${roomTitle(room)}${workflowTitleSuffix}${broken > 0 ? `（${broken} 个成员上一轮出错）` : ''}${running ? '（正在运行）' : ''}${queued > 0 ? `（排队 ${queued} 条）` : ''}${pendingAsk > 0 ? `（${askHint}）` : ''}${unread > 0 ? `（${unread} 条未读）` : ''}`}
                className={`relative flex w-full items-center justify-center rounded-lg py-2 ${
                    active
                        ? 'bg-sidebar-accent text-sidebar-accent-foreground'
                        : 'text-sidebar-foreground/70 hover:bg-sidebar-accent/60'
                }`}
            >
                <span className="relative inline-flex shrink-0">
                    <StatusGlyph room={room} iconClass="size-4" running={running} broken={broken > 0} />
                    {unread > 0 && <UnreadBadge count={unread} />}
                </span>
                {/* 排队：灰**沙漏**（用户 2026-11-26：转圈会被读成「正在跑」，跟聊天窗口那颗
                    Bot N（真在跑）对不上 —— 两个词说的是两件事）。
                    在跑 = 已经有东西在动（StatusGlyph 的绿点呼吸）；排队 = 还没轮到它。
                    项目行也算：它下面的任务有投递在排队时，这一行该看得见。 */}
                {queued > 0 && (
                    <span
                        title={`${queued} 条消息在排队等 bot 接收（含重启后待续跑）—— 不是在跑`}
                        aria-label="有消息在排队"
                        className="absolute bottom-1 left-1"
                    >
                        <Hourglass className="size-2.5 text-zinc-400" />
                    </span>
                )}
                {hasDraft && (
                    <span
                        title="有未提交的草稿"
                        aria-label="有未提交的草稿"
                        className="absolute right-1 top-1 size-1.5 rounded-full bg-amber-400"
                    />
                )}
                {unread > 0 && (
                    <span
                        title={`${unread} 条未读`}
                        aria-label="有未读消息"
                        className="absolute left-1 top-1 size-1.5 rounded-full bg-blue-400"
                    />
                )}
                {pendingAsk > 0 && (
                    <span
                        title={askHint}
                        aria-label="有提问等你回答"
                        className="absolute bottom-1 right-1 size-1.5 rounded-full bg-sky-400"
                    />
                )}
            </a>
        );
    }

    return (
        <div
            className={`group relative ${LIST_ROW_BASE} text-xs ${
                // 底色只表「当前在看哪一行」。**运行态不碰底色**（2026-11-25 用户报「选中状态错乱」：
                // 两行共用 bg-accent，一列里看着都像选中）—— 运行只画在状态图标那颗呼吸点上。
                active
                    ? 'bg-sidebar-accent text-sidebar-accent-foreground'
                    : 'text-sidebar-foreground/70 hover:bg-sidebar-accent/60'
            }`}
        >
            {/* 状态图标在**标题前**（用户：像 GitHub 的 open / closed）：行里唯一的前缀图标。
                原先这里同时有「文件夹/清单图标 + 行尾状态胶囊 + 行尾默认应答色点」三件套，
                同一个问题说了三遍 —— 用户报「信息太多」。
                项目没有 open / closed 这回事，形状是文件夹；但“出错红 / 在跑呼吸”两种容器
                一样有（同一个 `StatusGlyph`，别在行里各写一遍）。 */}
            {/* 项目行最前面是折叠箭头：它在**行首**而不是行尾 —— 这里表示的是「下面那一堆子项」，
                和 GitHub / 文件树一个读法。收起时行尾补一个未关闭任务数，否则看不出里面还有东西。 */}
            {isProject && onToggleCollapse !== undefined && (
                <Button
                    variant="ghost"
                    size="icon-xs"
                    onClick={(event) => {
                        event.stopPropagation();
                        onToggleCollapse();
                    }}
                    title={collapsed ? '展开这个项目的任务' : '收起这个项目的任务'}
                    aria-label={collapsed ? '展开' : '收起'}
                    aria-expanded={!collapsed}
                    className="shrink-0 -ml-1 text-muted-foreground hover:bg-sidebar-accent"
                >
                    {collapsed ? <ChevronRight className="size-3.5" /> : <ChevronDown className="size-3.5" />}
                </Button>
            )}

            <span className="relative inline-flex shrink-0">
                {/* 只画形状，不接点击：状态切换现在有行尾那颗**显式**的关闭/打开按钮。
                    一颗图标既当状态又当开关，双击误触就直接把任务关了（用户报过这个隐含交互）。 */}
                <StatusGlyph room={room} iconClass="size-3.5" running={running} broken={broken > 0} />
                {/* 未读挂在**图标上**（用户 2026-11-26）：它属于“这个房间”，不属于某一行文字位置；
                    单独占一列会把每一行都拉宽，而它大多数时候是 0。 */}
                {unread > 0 && <UnreadBadge count={unread} />}
            </span>
            {/* 排队（与 compact 态同一颗：灰沙漏）—— 重启后待续跑的投递在这一行看得见了。
                用沙漏不用转圈：转圈与「正在跑」同形，用户会以为这行在干活（2026-11-26 报）。 */}
            {queued > 0 && (
                <span
                    title={`${queued} 条消息在排队等 bot 接收（含重启后待续跑）—— 不是在跑`}
                    aria-label="有消息在排队"
                    className="shrink-0"
                >
                    <Hourglass className="size-3.5 text-zinc-400" />
                </span>
            )}

            {/* 任务编号（#14）：紧跟在状态图标后面 —— 它是这一行除了标题之外唯一的**身份**。
                用户要认「#14 那个任务」，标题可能重名 / 被改；编号不会。 */}
            {number !== undefined && (
                <span className="shrink-0 text-xs tabular-nums text-muted-foreground/70">#{number}</span>
            )}

            {isWorkflow ? (
                /*
                 * 工作流行的标题（2026-12-06 用户）：**双击可改**，与任务行同一个交互。
                 *
                 * 以前这里是个只读的 `<a>`，名字只能由起跑那句需求原话自动派生 —— 于是
                 * 侧栏上几条 run 分不出谁是谁（标题都是需求前缀，截断后全一样）。
                 * 真源是 `flow_runs.title`，改名走 `flow.rename`（不写 room.data：那是投影）。
                 *
                 * `mode="double"` + `href`：单击照旧导航（新标签页 / 复制链接交给浏览器），
                 * 双击进入编辑 —— 与 `EditableName` 在任务行上的行为完全一致。
                 */
                <EditableName
                    value={roomTitle(room)}
                    mode="double"
                    editing={renaming}
                    onEditingChange={setRenaming}
                    onClick={() => openRoom(room, rooms)}
                    href={href}
                    title={`${roomTitle(room) === '' ? '工作流' : roomTitle(room)}${workflowTitleSuffix}（双击改名）`}
                    onCommit={(next) => {
                        const runId = typeof room.data['runId'] === 'string' ? room.data['runId'] : '';
                        if (runId === '') return;
                        void actions.renameWorkflowRun(runId, next);
                    }}
                />
            ) : (
                <EditableName
                    value={roomTitle(room)}
                    mode="double"
                    editing={renaming}
                    onEditingChange={setRenaming}
                    onClick={() => openRoom(room, rooms)}
                    href={href}
                    onCommit={(next) => void actions.renameRoom(room.id, next)}
                />
            )}

            {/* 归属 tag（现在只有置顶区传）：任务从项目树挪进置顶区之后，项目名是它唯一定位不了的
                信息 —— 跨项目列表里两个项目下都叫「修个 bug」的任务光看名字分不清。
                与历史行同一套刻度；不传就不渲染（其他区不多一个空格子）。 */}
            {tag !== undefined && (
                <span
                    title={`项目：${tag}`}
                    className="max-w-[45%] shrink-0 truncate rounded border px-1.5 text-xs text-sidebar-foreground/70"
                >
                    {tag}
                </span>
            )}

            {/* 工作流的状态与进度（2026-12-06 用户：「workflow room 的状态也要提示出来，
                和任务的提示类似，要完整提示」）。
                两枚小胶囊，各说一件事 —— 与侧栏那条「一个形状只说一件事」的规矩一致：
                  · 状态：pending 时说的是**原因**（等你处理 / 这一步失败了 / 已停工…），
                    因为「搁置」一个词盖了五种完全不同的处境；
                  · 阶段：`2/6 · 评审`，回答「跑到哪了」。
                颜色跟状态图标（`StatusGlyph` 的 `WORKFLOW_INK`）同一个色系；
                运行中的那几次还有图标上的呼吸点，这里不重复画。 */}
            {/*
             * **导航行不显示状态文字**（2026-12-06 用户：「导航栏 flow 不要显示文字状态，
             * 只显示当前错误/未读/ask 审批等核心信息，和任务同构，不要乱显示其他信息」）。
             *
             * 以前这里挂两枚胶囊（状态词 + `1/5 · 实现`），而状态词在 `pending` 时还说原因
             * （「干预中：等你处理」）—— 一列里同一段字反复出现，把标题挤成省略号，
             * 而它想说的「要不要我动手」完全可以用图标颜色 / 标记说清。
             * 完整状态（第几段 / 验收 / 打回次数）全部留在 title 悬停里（`workflowTitleSuffix`）
             * 与工作流页头上 —— 导航只回答「哪一条、有没有事」。
             */}

            {isProject && collapsed && (openTaskCount ?? 0) > 0 && (
                <span
                    title={`${openTaskCount} 个未关闭任务`}
                    className="shrink-0 rounded-full border px-1.5 text-xs tabular-nums text-muted-foreground"
                >
                    {openTaskCount}
                </span>
            )}

            {hasDraft && (
                <span title="有未提交的草稿" aria-label="有未提交的草稿" className="shrink-0 text-amber-500">
                    <PenLine className="size-3" />
                </span>
            )}

            {/* 提问在等你答：颜色跟提问卡上的 HelpCircle 一致（天蓝），形状也一样 ——
                看见行上的 ? 就知道房间里那张卡长什么样。数字只在多于一个时显示。 */}
            {pendingAsk > 0 && (
                <span
                    title={askHint}
                    aria-label="有提问等你回答"
                    className="flex shrink-0 items-center gap-0.5 text-sky-400"
                >
                    <HelpCircle className="size-3" />
                    {pendingAsk > 1 && <span className="text-xs tabular-nums">{pendingAsk}</span>}
                </span>
            )}

            {/* 最后活动：紧贴行尾，这样列表里的时间是一列对齐的。
                **紧凑相对式**（用户 2026-11-26：“改回 1m / 1d 这种”）—— 绝对时刻进悬停。
                没聊过的任务显示「—」。
                工作流行**不显示**：它行尾已经够挤（状态要进悬停），而这个时间对「要不要现在点进去」
                没有帮助（run 的活跃度看那颗呼吸点就够了）。 */}
            {!isProject && !isWorkflow && (
                <span
                    title={
                        activityAt === undefined
                            ? '会话里还没有消息（这个任务没和 agent 说过话）'
                            : `最后活动 ${formatAtAbsolute(activityAt)}`
                    }
                    className="shrink-0 text-xs tabular-nums text-muted-foreground/60"
                >
                    {activityAgo ?? '—'}
                </span>
            )}

            {/* 任务行尾两个常驻按钮：关闭/打开与 ⋮；项目行的「新建任务」是行内独立按钮，
                不藏在菜单里。低频的重命名 / 删除留在菜单。 */}
            {/*
             * 行尾动作（新建任务 / 关闭打开 / ⋮）走**绝对定位**，2026-11-27 第三次改：
             *   · 11-26 版：常驻 —— 按钮占掉的宽度比标题还多，标题 truncate 到剩几个字；
             *   · 11-27 一版：`opacity-0 group-hover:opacity-100` —— 不抖动，但照样占位；
             *   · 11-27 二版：`hidden group-hover:inline-flex` —— 宽度还给标题了，
             *     但 hover 那一刻标题被重新 truncate、整棵树跟着抖（用户当日报的抖动）。
             * 绝对定位同时满足两件：**不参与布局**（标题永远拿到全宽、hover 前后行高行宽都不变），
             * 也不占常驻空间。代价只在 hover 时浮在标题尾部几个字上 —— 加一层左侧渐隐过渡。
             */}
            {/* 工作流行没有行尾动作：置顶 / 关闭 / 重命名 / 删除对它都不成立（它不是任务，
                也不是能单独删的容器 —— `rooms.delete` 只删 entity 行，`workflow_runs.room_id`
                还指着它，重启后会被 `listRooms` 重新读成一个幽灵房间）。 */}
            {!isWorkflow && (
                <div className="pointer-events-none absolute inset-y-0 right-1 flex items-center gap-0 rounded-r-lg bg-gradient-to-l from-background via-background pl-4 opacity-0 transition-opacity group-hover:pointer-events-auto group-hover:opacity-100 focus-within:pointer-events-auto focus-within:opacity-100">
                    {isProject && onCreateTask !== undefined && (
                        <Button
                            variant="ghost"
                            size="icon-2xs"
                            onClick={(event) => {
                                event.stopPropagation();
                                onCreateTask();
                            }}
                            title={`在「${roomTitle(room)}」下新建任务`}
                            aria-label={`在「${roomTitle(room)}」下新建任务`}
                            className="hidden shrink-0 text-muted-foreground group-hover:inline-flex focus-visible:inline-flex"
                        >
                            <ListPlus className="size-3.5" />
                        </Button>
                    )}

                    {/* 置顶：**行上的显式按钮**，不藏在 ⋮ 里（用户 2026-11-28：“放到外面，用的很频繁”）。
                    放在动作区最左（最靠近标题）：它是这颗行上最常点的一颗；关闭/打开是
                    完成时才点一次的（低频），排在它右边。只对任务 —— 项目本来就在树顶。 */}
                    {isTask && (
                        <Button
                            variant="ghost"
                            size="icon-2xs"
                            onClick={(event) => {
                                event.stopPropagation();
                                void actions.setPinned(room.id, !pinned);
                            }}
                            title={pinned ? '取消置顶（回到项目树里）' : '置顶到侧栏顶部'}
                            aria-label={pinned ? '取消置顶' : '置顶'}
                            aria-pressed={pinned}
                            className="hidden shrink-0 text-muted-foreground group-hover:inline-flex focus-visible:inline-flex"
                        >
                            {pinned ? <PinOff className="size-3.5" /> : <Pin className="size-3.5" />}
                        </Button>
                    )}

                    {isTask && (
                        <Button
                            variant="ghost"
                            size="icon-2xs"
                            onClick={(event) => {
                                event.stopPropagation();
                                void actions.setRoomStatus(room.id, openTask ? 'closed' : 'open');
                            }}
                            title={openTask ? '关闭这个任务（收进历史，不再挂在项目树下）' : '重新打开这个任务'}
                            aria-label={openTask ? '关闭任务' : '打开任务'}
                            className="hidden shrink-0 text-muted-foreground group-hover:inline-flex focus-visible:inline-flex"
                        >
                            {openTask ? <CheckCircle2 className="size-3.5" /> : <RotateCcw className="size-3.5" />}
                        </Button>
                    )}

                    <MenuButton
                        // 显隐由外层绝对定位容器统一管（见上），这里不再各自切 display
                        className="shrink-0 text-muted-foreground"
                        // 与旁边三颗行内动作同高（20px）：这一排是密集动作，24px 那档并排会过宽
                        size="icon-2xs"
                        items={[
                            {
                                key: 'rename',
                                label: '重命名',
                                icon: <Pencil className="size-3.5" />,
                                onClick: () => setRenaming(true),
                            },
                            // 「置顶」不在这里：它常用，已经提到行尾的显式按钮（同上）。菜单里再放一份
                            // 就是同一个动作两个入口 —— 一处改了另一处忘了，用户还得猜点哪个。
                            {
                                key: 'delete',
                                label: isProject ? '删除项目' : '删除任务',
                                icon: <Trash2 className="size-3.5" />,
                                onClick: () => onRequestDelete(room),
                                danger: true,
                            },
                        ]}
                    />
                </div>
            )}
        </div>
    );
}

/**
 * 行组件。`memo` 在这里：父级（`App` / `Sidebar` / 三个 nav 块）重渲时，props 没变就
 * 直接跳到本行 —— 而「本行自己那一格变了」靠的是行内的单值订阅，不靠 props。
 */
export const RoomRow = React.memo(RoomRowView);

/**
 * 未读数挂在**图标**右上角的角标（用户 2026-11-26：不要单独一列）。
 *
 * 蓝底白字，与「等你回答」那颗天蓝 `?` 分开：那个是“卡在你这”，这个是“有结果了，去看看吧”。
 * 超过 99 写 `99+`（几百条时那个数字本身没有信息量）。
 */
function UnreadBadge({ count }: { count: number }) {
    return (
        <span
            title={`${count} 条未读`}
            aria-label="有未读消息"
            className="absolute -right-1.5 -top-1 inline-flex min-w-3 items-center justify-center rounded-full bg-blue-500 px-1 text-[9px] font-medium leading-3 text-white"
        >
            {count > 99 ? '99+' : count}
        </span>
    );
}
