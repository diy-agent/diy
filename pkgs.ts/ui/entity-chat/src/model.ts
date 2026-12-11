// model.ts —— 类型从 chat-core 来；这里只留 UI 用的常量与再导出（避免两处定义漂移）。

import { answeringBotOf, type Bot } from '@diy-agent/chat-core';
import type { RoomView } from '@diy-agent/protocol';

export type { Author, Bot, Delivery, Item, TurnEndReason } from '@diy-agent/chat-core';

/*
 * **UI 侧的房间就是摊平了域字段的那一行**（`RoomView`，没有 `data`）——
 * 2026-12-11 u248「消除 room」：`data` 是服务端替域对象抄的快照，不再下发给 UI。
 * 这个别名让各组件继续写 `import type { Room } from './model'`，读到的是行。
 */
export type Room = RoomView;
export { botsOf, dirOf, answeringBotOf } from '@diy-agent/chat-core';

export const DIR_SUGGESTIONS = ['~/git/diy/diy', '~/git/diy/diy-research', '~/git/cops', '~/git/sha'];

/** 已知的容器类型只用于图标/文案，未知类型按通用容器显示 */
export function roomTypeLabel(type: string): string {
    if (type === 'project') return '项目';
    if (type === 'task') return '任务';
    if (type === 'workflow') return '工作流';
    return type;
}

/**
 * 容器的显示名 —— **名字跟着容器走，Room 自己没有 name**（2026-11-22 裁）。
 *
 * 房间是虚拟概念（一个 id + 成员 + 模型），本身没有身份；它的显示名来自具体容器：
 *   · task    → `data.title`（任务标题，编号另显示）
 *   · project → `data.name`（项目名）
 *   · 其它    → 主成员 bot 的名字（「助手房间」的名字就是助手名），再退 id
 *
 * 传了 `bots` 才能退到 bot 名：通用容器（stock / 日历…）的 data 里没有名字字段，
 * 那时「这个房间是谁的」就是唯一有意义的称呼。
 */
export function roomTitle(room: Room, bots?: Record<string, Bot>): string {
    // 名字从**行上的域字段**取（2026-12-11 u248：`room.data` 那一层已经没了）
    const text = (key: 'title' | 'name' | 'desc' | 'runId'): string => {
        const value = room[key];
        return typeof value === 'string' ? value.trim() : '';
    };
    // title / name 都兜一下：任务用 title、项目用 name，插件容器可能只给了其中一个；
    // `desc` 是合并前老任务的一句话说描述 —— 老房间没 title 时它就是标题
    const own = text('title') || text('name') || text('desc');
    if (own !== '') return own;
    // 工作流：名字就是「这次要做什么」（run.data.title = <需求那句话> · <模板名>）。
    // 老数据没写 title 时退回 runId —— 别再落成「工作流」（侧栏一排同名，谁也分不清谁，2026-12-03 用户报）
    if (room.type === 'workflow') {
        const runId = text('runId');
        return runId === '' ? '工作流（未命名）' : runId;
    }
    const primary = bots === undefined ? undefined : answeringBotOf(room, bots);
    return primary?.name ?? room.id;
}

/**
 * 任务状态：落 `room.data.status`，值用英文短词 —— 它是落库字段，不是给人看的（label 才是）。
 *
 * **只有两态**，就是 GitHub issue 的 open / closed（用户：跟 GitHub 一样，closed 的就从项目树藏起来）：
 *   open = 绿圈（还在手上）· closed = 紫勾（收工，进「已关闭」表）。
 * 形状在 `components/RoomName.tsx::STATUS_ICON`（图标唯一实现），这里只给文字色。
 *
 * 三态 todo / doing / done 早已废：「进行中」不是状态 —— 真在跑没在跑看的是会话（running），
 * 而这个字段是人手填的结论。
 *
 * **读取侧不再归一**（2026-12-06）：以前这里有个 `LEGACY_STATUS`，把 todo/doing/done 与
 * 认不出的脏值一起折成 open —— 那意味着库里可以有任意脏值而永远不报错。现在归一挪到了
 * 该在的地方：迁移 040 折存量、`writeTask` 只认两态、表上有 CHECK。所以这里遇到
 * 非两态的值就是「库/协议坏了」，按 open 显示但**留警告**，别再把它当成正常情况。
 *
 * 已没有 `dot`（彩色圆点）字段：状态改成一个**形状**之后，圆点那套颜色就是第二份真相，
 * 留着早晚与图标对不上（这也是先前「同一个状态两处画法不同」的成因）。
 */
export const TASK_STATUSES = [
    { value: 'open', label: 'open', text: 'text-emerald-500' },
    { value: 'closed', label: 'closed', text: 'text-violet-400' },
] as const;

export type TaskStatus = (typeof TASK_STATUSES)[number]['value'];

const STATUS_VALUES = new Set<string>(TASK_STATUSES.map((item) => item.value));

/**
 * 容器上的状态。**不归一**：合法值原样用，其余按 open 显示并报警。
 *
 * 以前这里会默默把 todo/doing/done 与各种脏值折成 open —— 那让「库里出现了不该有的值」
 * 变成一个看不出来的状态。归一的责任已经交给迁移（040）、写入校验（`writeTask`）与表约束；
 * 走到这里的非法值只可能是协议/库真的坏了，所以要有声音（`console.warn`），
 * 而不是假装它一直是 open。
 */
export function taskStatusOf(room: Room): TaskStatus {
    const raw = room.status;
    if (typeof raw === 'string' && STATUS_VALUES.has(raw)) return raw as TaskStatus;
    console.warn(`[task-status] 房间 ${room.id} 的 status「${String(raw)}」不是 open / closed，按 open 显示`);
    return 'open';
}

/**
 * 关闭了没有：项目树按它过滤，已关闭表按它收集。
 * 只对 task 成立 —— 别的类型（project / stock…）没有 open/closed 这回事，
 * 哪怕它们的 data 里碰巧有 status 也不该被当成「已关闭」。
 */
export function isClosed(room: Room): boolean {
    return room.type === 'task' && taskStatusOf(room) === 'closed';
}

/**
 * 任务编号（`data.number`，后端按创建顺序分配、只增不减）。
 *
 * 只对 task 成立：别的容器（project / stock…）哪怕 data 里碰巧有 number，
 * 也不是「任务 #n」，不该出现在导航里。缺失 / 不是有限数字 → undefined（界面不显示，
 * 不拿 0 或 id 顶替 —— 编号要么是真的，要么就没有）。
 */
export function taskNumberOf(room: Room): number | undefined {
    if (room.type !== 'task') return undefined;
    const raw = room.number;
    return typeof raw === 'number' && Number.isFinite(raw) ? raw : undefined;
}

/**
 * 工作流实例状态（`room.data.status`）的说法。
 *
 * 真源是 `flow_runs.status`（`FlowRunStatus`），中文只在显示这一层出现 ——
 * 与任务状态（`TASK_STATUSES.label`）同一个分工。
 *
 * 2026-12-06 修：这里原来写的是**旧模型**的 `running / paused / done / aborted`，
 * 而那套值在新引擎里已经不存在（迁移 052 收成了五个）—— 于是侧栏上每个工作流行的
 * 状态字恒为 `undefined`，一行字什么都说明不了。现在按新值来，缺一个键就看得出来。
 */
export const WORKFLOW_STATUS_LABELS: Record<string, string> = {
    queued: '排队中',
    running: '处理中',
    pending: '搁置',
    completed: '已完成',
    failed: '失败',
    cancelled: '已取消',
};

/**
 * `pending` 的原因 → 中文（真源 `FlowReason`）。与 `FLOW_REASON_TEXT`（diy2 的 flowStatus.ts）同一份口径，
 * 但这份住在 UI 包里 —— 侧栏行不能依赖宿主包。叫不出名字的原因退回状态词。
 */
export const WORKFLOW_REASON_LABELS: Record<string, string> = {
    not_started: '还没开始',
    human_stage: '等你处理',
    manual: '干预中：等你处理',
    no_report: '跑完没交结论',
    failed: '这一步失败了',
    interrupted: '你停止了本轮',
    stopped: '已停工',
};

/** 工作流实例的状态文字；不是工作流、或状态是没见过的值 → undefined（界面不瞎猜） */
export function workflowStatusLabel(room: Room): string | undefined {
    if (room.type !== 'workflow') return undefined;
    const raw = room.status;
    return typeof raw === 'string' ? WORKFLOW_STATUS_LABELS[raw] : undefined;
}

/**
 * 一个 room 在导航行上**能说的事**的完整清单（2026-12-08 用户第 2 条：列一下 room 级状态）。
 *
 * 用户的判断是「工作流的状态大多是投影、和任务同构」。**六格确实同构**（下面表格第一段），
 * 因为它们走的是**同一批 hook**，不是各算一份。但**有两点必须说清**，否则这张表会骗人：
 *
 * ### ① 同构的六格（同一批 hook，工作流没有自己的实现）
 *
 * | 格子 | 来源 | 画在哪 |
 * |---|---|---|
 * | 在跑 | `useRunningOf(room.id)`（全实例活动流） | 状态图标上的绿点呼吸 |
 * | 排队 | `useQueuedOf(room.id)` | 灰沙漏（**不用转圈**：与在跑同形） |
 * | 等你回答（bot 主动提问） | `usePendingAskOf(room.id)` | 天蓝 `?` |
 * | 未读 | `useUnreadOf(room.id)` | 蓝点 / 图标角标 |
 * | 上一轮出错（按席位） | `useBrokenOf(room.id)` | 图标 rose |
 * | 有草稿 | `useHasDraft(room.id)` | ✎ |
 *
 * 行上还有两个**不是状态**的东西，列全是为了别让人以为漏了格子：
 *   · **最后活动时间**（`useLastActivityOf`）—— 一个时刻，不是状态；工作流行不显示它
 *     （它行尾已经够挤，run 活不活跃看那颗呼吸点），任务 / 项目行显示；
 *   · **当前选中高亮**（`useIsCurrentRoom`）—— 那是「我在看哪一行」，与房间自身状态无关
 *     （DESIGN §6.5：底色只表选中，运行态不碰底色）。
 *
 * ### ② 工作流**多出来**的一格：流程态（`data.status` + `data.reason`）
 *
 * 它回答「这次跑到哪、卡在等谁」，任务没有这个概念。生产者在 `apps/diy2/server/flow.ts`：
 *   · `status: 'running'` / `'failed'` / `'completed'` / `'cancelled'` —— 由 tick / afterPass / 人点按钮写；
 *   · `status: 'pending' + reason: 'human_stage'` —— `tick()` 走到人 / 动作阶段（**只是停下 + `saySystem`**）；
 *   · `status: 'pending' + reason: 'manual'` —— `afterPass()` 手动挡下 bot 干完不推进。
 *
 * **就这两个 reason 有生产者**。`FlowReason` 类型里还有 `not_started` / `no_report` /
 * `failed` / `interrupted` / `stopped`，但仓里没有任何代码写它们（`failed` 已提成独立
 * `status`，`reapStalled` 写的是 `status:'failed' + reason:'failed'`）。**别在这里给它们
 * 上色** —— 改了也不会生效，还会让后来人以为有那条路径。
 *
 * ### ③「等人审批」落在哪一格 —— 不是 `?`
 *
 * 这里曾经写错（2026-12-08 评审打回）：说「人阶段会发 `ask`，所以审批 = `?`」。
 * **不成立**：`tick()` 在人阶段只 `save(pending/human_stage)` + `saySystem('进入「X」阶段 ——
 * 等人确认')`，全程**不调 ask**；审批界面是 `FlowPage` 那张「等你确认」卡
 * （`diy2.flow.advance`），不是对话里的 AskCard。
 *
 * 所以正确归属是**流程态那一格**（amber，见 `navInkOf` 的 `human_stage` 分支）；
 * `?` 严格只表示「bot 主动提了个问题、等你回答」，两件事不能混 —— 混了之后
 * 用户看到 `?` 会去找一张并不存在的提问卡。
 *
 * ### ④ 任务多出来的一格：open / closed
 *
 * 那是**形状**（`STATUS_ICON`），不改色。工作流没有「关闭」这个动作：它的收工由
 * `isFinishedRun` 表达 —— 已关闭（完成 / 取消）的 run 直接离开导航，见 `workflowRunsOf`。
 *
 * ----
 *
 * **导航行的图标颜色口径——全部容器共用这一个函数**（2026-12-06 用户裁）。
 *
 * 用户原话：「项目图标、任务图标和工作流图标颜色改为一致，同构，现在五颜六色无法知道哪个是状态、
 * 哪个是已有颜色，默认都显示为无色的本色状态，只有对应状态才应该改颜色，比如问题色」。
 *
 * 所以：
 *   · 种类（项目 / 任务 open / closed / 工作流）**不改颜色** —— 形状已经说清了，`text-muted-foreground` 是本色；
 *   · 只有「要人管」的事实才上色：出错 = rose（问题色）、等你处理 = amber；
 *   · `running` 也不上色 —— 它已经有那颗呼吸点（DESIGN §6.5「运行态只画在图标那颗点上」）。
 *
 * 放在 model.ts 而不是组件里：`StatusGlyph` 与胶囊 / 行尾标记都要用同一份，各写一份就会漂。
 */
export function navInkOf(room: Room, broken: boolean): string {
    if (broken) return 'text-rose-400';
    if (room.type === 'workflow') {
        const status = typeof room.status === 'string' ? room.status : '';
        if (status === 'failed') return 'text-rose-400';
        /*
         * 「卡在人这儿」的两种（不是失败，但确实要人动一下）：
         *   human_stage —— 走到人阶段 / 动作阶段，本来就等他；
         *   manual      —— 手动挡，bot 干完了等他放行。
         *
         * 这两个是 `reason` 的**全部生产者**（`apps/diy2/server/flow.ts` 的 `tick` 与
         * `afterPass` 各写一处，`save(run, { status: 'pending', reason })` 只有这两处）。
         *
         * 曾经在这里加过 `no_report`（「跑完没交结论」）——2026-12-08 评审打回后撤掉了：
         * 全仓**没有任何地方写这个 reason**（`reapStalled` 那条路写的是
         * `status:'failed' + reason:'failed'`，同文件注释还明说「失败是独立状态，
         * 不再是 pending 的一个原因」）。加它等于改了一条永不生效的分支，而注释还会
         * 拿它当「与任务同构」的论据 —— 后来人照着查会查到一个不存在的生产者。
         * `FlowReason` 类型里留着它是历史（迁移 052 的说法），不是这里该上色的理由。
         *
         * `interrupted` / `stopped` 同样不上色：那是**人自己**按的暂停 / 停工，
         * 再催他一遍就是噪音（与「取消不算失败」同一个道理）。
         */
        if (status === 'pending') {
            const reason = typeof room.reason === 'string' ? room.reason : '';
            if (reason === 'human_stage' || reason === 'manual') return 'text-amber-400';
        }
    }
    return 'text-muted-foreground';
}

/**
 * 这一行的**一句话状态**：有原因就说原因（比「搁置」具体得多），没有就说状态。
 *
 * 为什么不止说 status（用户 2026-12-06：「状态也要提示出来，和任务的提示类似，要完整提示」）：
 * `pending` 一个词盖了五种完全不同的处境 —— 等你点下一步、你自己按了干预、
 * bot 跑完没交结论、这一步失败了、你把它停了。不说清是哪一种，人就不知道要不要动手。
 */
export function workflowStateText(room: Room): string | undefined {
    if (room.type !== 'workflow') return undefined;
    const status = typeof room.status === 'string' ? room.status : '';
    if (status === '') return undefined;
    const reason = typeof room.reason === 'string' ? room.reason : '';
    if (status === 'pending' && reason !== '') {
        const named = WORKFLOW_REASON_LABELS[reason];
        if (named !== undefined) return named;
    }
    return WORKFLOW_STATUS_LABELS[status];
}

/** 工作流当前跑到哪一步（`data.cursor`）；还没开始 / 不是工作流 → undefined */
export function workflowCursorOf(room: Room): string | undefined {
    if (room.type !== 'workflow') return undefined;
    const raw = room.cursor;
    return typeof raw === 'string' && raw !== '' ? raw : undefined;
}

/**
 * 工作流跑到「第几段 / 共几段」的那一段文字（`2/6 · 评审`）；老数据没有这些键 → undefined。
 *
 * 三种旧字段都认：新引擎写 `stageIndex / stageTotal / currentStageName`，
 * 旧数据库里可能只有 `cursor`（阶段 id）。两种形态都认，界面不必按版本分支。
 */
export function workflowStageText(room: Room): string | undefined {
    if (room.type !== 'workflow') return undefined;
    const index = room.stageIndex;
    const total = room.stageTotal;
    const name = room.currentStageName;
    const label = typeof name === 'string' && name !== '' ? name : workflowCursorOf(room);
    if (typeof index === 'number' && typeof total === 'number' && total > 0) {
        return label === undefined
            ? `${String(index)}/${String(total)}`
            : `${String(index)}/${String(total)} · ${label}`;
    }
    return label;
}

/**
 * 一个容器名下挂的工作流 room，**新的在前**。
 *
 * 判据是 `data.ownerId`（归属抽象，迁移 053/055 之后的唯一口径）：任务和项目都能起 run，
 * 两边走同一条路。早先这里读的是 `data.taskId` —— 那个列 2026-12-06 已被删掉，
 * 投影出来恒为字符串 `"undefined"`，于是子行一个都找不到（工作流挂不回任务下）。
 *
 * 为什么挂在父容器下面而不是当独立容器平铺：工作流是「这件事的一次跑法」，不是与父容器
 * 并列的另一件事（2026-12-01 用户口径：步骤即 bot、实例绑目标）。侧栏树里它该是子节点，
 * 否则一个任务跑三次就有三行同名 room 散在外面，认不出谁是谁的。
 *
 * **已关闭的不列**（2026-12-06 用户：「导航栏请过滤掉已完成的工作流」；
 * 2026-12-08 用户补齐第二句：「应隐藏**已关闭**的，包括完成和取消的」）：
 * 「关闭」= `completed` **和** `cancelled`，两个都是收工，跑完的 run 不再需要盯，平铺在树里
 * 只会把「还在跑的」挤下去。它们仍然找得到 —— 进任务页的工作流 view（那里按
 * 「历史工作流」折叠），或者直接开 `/workflow/<runId>`。
 *
 * `failed` **不算关闭**，照样列：那是「它停在那儿、可能要救」的信息，藏起来等于让人丢了一条卡住的活。
 * 这一条口径只在 `isFinishedRun` 里写一遍 —— 父容器下面（`workflowRunsOf`）与「未归属」
 * （`isHiddenFromNav`）两处都走它，各写一份的话迟早只有一处跟上（这次就是 cancel 漏了）。
 *
 * 顺序取「列表里的倒序」：`rooms.list` 按 `created_at` 升序给，倒过来正好最新一次在最上面。
 */
export function workflowRunsOf(owner: Room, rooms: Room[]): Room[] {
    if (owner.type !== 'task' && owner.type !== 'project') return [];
    return rooms
        .filter((room) => room.type === 'workflow' && room.ownerId === owner.id && !isFinishedRun(room))
        .reverse();
}

/**
 * 这一次运行**已关闭**（`completed` / `cancelled`）：导航不收它，见 `workflowRunsOf`。
 *
 * 两个状态合成一件事，因为对「还要不要盯」来说它们没有区别 —— 都是一次跑法结束了。
 * 界面上的区别（已完成 / 已取消）由 `workflowStateText` 说，不在这里分叉。
 */
export function isFinishedRun(room: Room): boolean {
    if (room.type !== 'workflow') return false;
    const status = room.status;
    return status === 'completed' || status === 'cancelled';
}

/** 导航那一行要不要在**关闭**时自动隐掉（现在只有工作流有这回事） */
export function isHiddenFromNav(room: Room): boolean {
    return isFinishedRun(room);
}

/**
 * 关闭时刻（毫秒，落 `room.data.closedAt`，关闭时由 `store.setRoomStatus` 顺手盖上）。
 * 三态时代留下的 done 没有这个键 —— 返回 undefined：排序垫底、单元格显示「—」。
 */
export function closedAtOf(room: Room): number | undefined {
    const raw = room.closedAt;
    return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : undefined;
}

/**
 * 置顶时刻（`data.pinnedAt`）：有值 = 被 pin，值就是 pin 的那一刻。
 *
 * 为什么不是布尔：置顶区要按它排序（后 pin 的在最上面），布尔还得另开一个键放时刻；
 * 取消置顶传 `null` 把键删掉 —— 与 `closedAt` 同一个范式，`RoomActor.update` 把 null 当删除。
 * 时刻只由 UI 盖（`actions.setPinned`）：CLI / 手改 data 直接写 true 不算置顶。
 */
export function pinnedAtOf(room: Room): number | undefined {
    const raw = room.pinnedAt;
    return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : undefined;
}

/** 这一行是不是被置顶了（只有任务有意义，见 `pinnedTasksOf`） */
export function isPinned(room: Room): boolean {
    return pinnedAtOf(room) !== undefined;
}

/**
 * 历史行的关闭时间：**相对**说法（「3 小时前」），不是时间戳。
 *
 * 侧栏只有 256px，一行里塞着名字 + 项目 tag，再放 `2026-11-17 06:14` 就把名字挤没了；
 * 而翻历史时关心的是「多久以前」，绝对时刻放 `title`（悬停可见）更合适。
 * 超过一周就给日期 —— 「23 天前」这种说法没人真的在算。
 *
 * `now` 可注入：测试不能依赖真实时钟。
 */
export function formatClosedAgo(closedAt: number | undefined, now: number = Date.now()): string | undefined {
    if (closedAt === undefined) return undefined;
    const diff = now - closedAt;
    // 将来时间（时钟回拨 / 手工改库）：别说「-3 分钟前」，退化成「刚刚」
    if (diff < 60_000) return '刚刚';
    const minutes = Math.floor(diff / 60_000);
    if (minutes < 60) return `${minutes} 分钟前`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `${hours} 小时前`;
    const days = Math.floor(hours / 24);
    if (days < 7) return `${days} 天前`;
    const date = new Date(closedAt);
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    // 跨年才带年份：同年的历史行写 `11-17` 就够
    return date.getFullYear() === new Date(now).getFullYear()
        ? `${month}-${day}`
        : `${date.getFullYear()}-${month}-${day}`;
}

/** 悬停用的绝对时刻（本地时区，精确到分钟） */
export function formatAtAbsolute(at: number | undefined): string | undefined {
    if (at === undefined) return undefined;
    const date = new Date(at);
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * 列表 / 消息头上直接显示的时刻：**绝对时间**（用户 2026-11-24：不要「2m / 3h」）。
 *
 * 三级精度，都是为了在窄格里只写必要的部分：
 *   · 当天 → `22:32`（列表里天天看的都是今天，年份月份是纯噪音）
 *   · 同年 → `11-24 22:32`
 *   · 跨年 → `2026-11-24 22:32`
 *
 * 与 `formatAtAbsolute` 的分工：那个是「完整、永不该歧义」的悬停版；这个是「能省则省」的
 * 显示版。两者同源，只差省略策略 —— **别各写一份日期拼装**。
 */
export function formatClock(at: number | undefined, now: number = Date.now()): string | undefined {
    if (at === undefined) return undefined;
    const date = new Date(at);
    const pad = (n: number) => String(n).padStart(2, '0');
    const clock = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
    const today = new Date(now);
    if (date.toDateString() === today.toDateString()) return clock;
    const monthDay = `${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
    return date.getFullYear() === today.getFullYear()
        ? `${monthDay} ${clock}`
        : `${date.getFullYear()}-${monthDay} ${clock}`;
}

/** 历史行的关闭时刻（与上面同一个实现，名字分开只因为两处含义不同） */
export function formatClosedAtAbsolute(closedAt: number | undefined): string | undefined {
    return formatAtAbsolute(closedAt);
}

/**
 * 「最后活动」：**压缩**的裤位写法（`刚刚` / `12m` / `3h` / `3d` / `11-17`）。
 *
 * 跟关闭时间（`formatClosedAgo`，写「3 小时前」）不是一个写法，故意的：
 * 关闭时间只在历史区出现一两行，说清楚更值；最后活动要**每一行**都带（项目树里
 * 所有未关闭任务一起显示），256px 侧栏里写「3 小时前」会把任务名挤成省略号。
 * 绝对时刻一律放 `title`。
 *
 * `now` 可注入：测试不能依赖真实时钟。
 */
export function formatActivityAgo(at: number | undefined, now: number = Date.now()): string | undefined {
    if (at === undefined) return undefined;
    const diff = now - at;
    // 将来时间（时钟回拨 / 手工改库）：不说「-3m」
    if (diff < 60_000) return '刚刚';
    const minutes = Math.floor(diff / 60_000);
    if (minutes < 60) return `${minutes}m`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `${hours}h`;
    const days = Math.floor(hours / 24);
    if (days < 7) return `${days}d`;
    const date = new Date(at);
    const pad = (n: number) => String(n).padStart(2, '0');
    const month = pad(date.getMonth() + 1);
    const day = pad(date.getDate());
    // 跨年才带年份，跟关闭时间一个规则
    return date.getFullYear() === new Date(now).getFullYear()
        ? `${month}-${day}`
        : `${date.getFullYear()}-${month}-${day}`;
}

/**
 * 「多久以前」的压缩写法（`刚刚` / `12m` / `3h` / `3d` / `11-17`），与 `formatActivityAgo` 同实现。
 *
 * 两个名字分开放是因为**用途不同**，不是为了分开实现：
 *   - 项目树的任务行 = 「最后活动」；
 *   - 历史任务行 = 「关闭于」（那一列就是历史区的排序键，显示别的字段会看着乱序）。
 * 压缩写法本身与字段无关，所以在最底下转名一次就好，不要拷一份实现 —— 两份实现
 * 早晚会有一处改了另一处没改。
 */
export { formatActivityAgo as formatCompactAgo };

export function statusMeta(status: TaskStatus): (typeof TASK_STATUSES)[number] {
    return TASK_STATUSES.find((item) => item.value === status) ?? TASK_STATUSES[0];
}

/** 点一下在 open / closed 之间切（两态，所以是 toggle，不是循环里的下一个） */
export function toggleTaskStatus(status: TaskStatus): TaskStatus {
    return status === 'open' ? 'closed' : 'open';
}

/**
 * 树里该不该出现：已关闭的任务不进项目树（用户：closed 的藏起来）。
 * 非任务（以后别的子类型）一律照旧显示 —— 它们没有 open/closed 这回事。
 */
export function visibleInTree(room: Room): boolean {
    return !isClosed(room);
}

/**
 * 项目树 / 未归属里该不该出现这一行 = `visibleInTree` **再去掉置顶的**。
 *
 * 置顶的任务从原位挪走（用户 2026-11-28 裁「去重」）：同一任务在树上出现两次会双高亮、
 * 两处 hover 动作各一份，而且「关掉它」这种动作两行都能点、看不出点的是哪个。
 * 归属改由置顶行上的项目 tag 认（与历史区同一个做法）。
 */
export function visibleInProjectTree(room: Room): boolean {
    return visibleInTree(room) && !isPinned(room);
}

/**
 * 导航底部「历史任务」区的行：所有已关闭的任务，按关闭时刻倒序（最近关的在最上面）。
 * 没有 `closedAt` 的老数据垫底（当 0）—— 不给它们抢最近的位置。
 */
export function closedTasksOf(rooms: Room[]): Room[] {
    return rooms.filter(isClosed).sort((a, b) => (closedAtOf(b) ?? 0) - (closedAtOf(a) ?? 0));
}

/**
 * 侧栏顶部「置顶」区的行：被 pin 的**任务**，按 pin 时刻倒序（最后 pin 的在最上面）。
 *
 * 三条口径：
 *   · 只收 `type === 'task'` —— pin 是对「这一件事」的惦记，项目本来就在树顶（2026-11-28 裁）；
 *   · 已关闭的**过滤掉**：关掉的任务归历史区。UI 这层过滤 + `setRoomStatus` 落库时清
 *     `pinnedAt`，两处都做 —— 只靠落库那处，CLI 改状态就会留下一条看不见的 pin；
 *   · 没有 `pinnedAt` 的老数据自然不在里面（不需要迁移）。
 */
export function pinnedTasksOf(rooms: Room[]): Room[] {
    return rooms
        .filter((room) => room.type === 'task' && !isClosed(room) && isPinned(room))
        .sort((a, b) => (pinnedAtOf(b) ?? 0) - (pinnedAtOf(a) ?? 0));
}
