// model.ts —— 类型从 chat-core 来；这里只留 UI 用的常量与再导出（避免两处定义漂移）。

import { answeringBotOf, type Bot } from '@diy-agent/chat-core';
import type { ChatView } from '@diy-agent/protocol';

export type { Author, Bot, Delivery, Item, TurnEndReason } from '@diy-agent/chat-core';

/*
 * **UI 侧的房间就是摊平了域字段的那一行**（`ChatView`，没有 `data`）——
 * 2026-12-11 u248「消除 chat」：`data` 是服务端替域对象抄的快照，不再下发给 UI。
 * 这个别名让各组件继续写 `import type { Chat } from './model'`，读到的是行。
 */
export type Chat = ChatView;
export { botsOf, dirOf, answeringBotOf } from '@diy-agent/chat-core';

export const DIR_SUGGESTIONS = ['~/git/diy/diy', '~/git/diy/diy-research', '~/git/cops', '~/git/sha'];

/** 已知的容器类型只用于图标/文案，未知类型按通用容器显示 */
export function chatTypeLabel(type: string): string {
    if (type === 'project') return '项目';
    if (type === 'task') return '任务';
    return type;
}

/**
 * 容器的显示名 —— **名字跟着容器走，Chat 自己没有 name**（2026-11-22 裁）。
 *
 * 房间是虚拟概念（一个 id + 成员 + 模型），本身没有身份；它的显示名来自具体容器：
 *   · task    → `data.title`（任务标题，编号另显示）
 *   · project → `data.name`（项目名）
 *   · 其它    → 主成员 bot 的名字（「助手房间」的名字就是助手名），再退 id
 *
 * 传了 `bots` 才能退到 bot 名：通用容器（stock / 日历…）的 data 里没有名字字段，
 * 那时「这个房间是谁的」就是唯一有意义的称呼。
 */
export function chatTitle(chat: Chat, bots?: Record<string, Bot>): string {
    // 名字从**行上的域字段**取（2026-12-11 u248：`chat.data` 那一层已经没了）
    const text = (key: 'title' | 'name' | 'desc'): string => {
        const value = chat[key];
        return typeof value === 'string' ? value.trim() : '';
    };
    // title / name 都兜一下：任务用 title、项目用 name，插件容器可能只给了其中一个；
    // `desc` 是合并前老任务的一句话说描述 —— 老房间没 title 时它就是标题
    const own = text('title') || text('name') || text('desc');
    if (own !== '') return own;
    const primary = bots === undefined ? undefined : answeringBotOf(chat, bots);
    return primary?.name ?? chat.id;
}

/**
 * 任务状态：落 `chat.data.status`，值用英文短词 —— 它是落库字段，不是给人看的（label 才是）。
 *
 * **只有两态**，就是 GitHub issue 的 open / closed（用户：跟 GitHub 一样，closed 的就从项目树藏起来）：
 *   open = 绿圈（还在手上）· closed = 紫勾（收工，进「已关闭」表）。
 * 形状在 `components/ChatName.tsx::STATUS_ICON`（图标唯一实现），这里只给文字色。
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
export function taskStatusOf(chat: Chat): TaskStatus {
    const raw = chat.status;
    if (typeof raw === 'string' && STATUS_VALUES.has(raw)) return raw as TaskStatus;
    console.warn(`[task-status] 房间 ${chat.id} 的 status「${String(raw)}」不是 open / closed，按 open 显示`);
    return 'open';
}

/**
 * 关闭了没有：项目树按它过滤，已关闭表按它收集。
 * 只对 task 成立 —— 别的类型（project / stock…）没有 open/closed 这回事，
 * 哪怕它们的 data 里碰巧有 status 也不该被当成「已关闭」。
 */
export function isClosed(chat: Chat): boolean {
    return chat.type === 'task' && taskStatusOf(chat) === 'closed';
}

/**
 * 任务编号（`data.number`，后端按创建顺序分配、只增不减）。
 *
 * 只对 task 成立：别的容器（project / stock…）哪怕 data 里碰巧有 number，
 * 也不是「任务 #n」，不该出现在导航里。缺失 / 不是有限数字 → undefined（界面不显示，
 * 不拿 0 或 id 顶替 —— 编号要么是真的，要么就没有）。
 */
export function taskNumberOf(chat: Chat): number | undefined {
    if (chat.type !== 'task') return undefined;
    const raw = chat.number;
    return typeof raw === 'number' && Number.isFinite(raw) ? raw : undefined;
}

export function statusInkOf(broken: boolean, running = false): string {
    if (broken) return 'text-destructive';
    if (running) return 'text-emerald-500';
    return 'text-muted-foreground';
}

/**
 * 导航行的图标颜色口径 —— **全部容器共用这一个函数**：本色是次要色，只有「要人管」的事实才上色
 * （出错 = rose）；在跑不吃色（DESIGN §6.5：运行态只画在图标那颗呼吸点上）。
 */
export function navInkOf(_chat: Chat, broken: boolean, running = false): string {
    return statusInkOf(broken, running);
}

/**
 * 关闭时刻（毫秒，落 `chat.data.closedAt`，关闭时由 `store.setChatStatus` 顺手盖上）。
 * 三态时代留下的 done 没有这个键 —— 返回 undefined：排序垫底、单元格显示「—」。
 */
export function closedAtOf(chat: Chat): number | undefined {
    const raw = chat.closedAt;
    return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : undefined;
}

/**
 * 置顶时刻（`data.pinnedAt`）：有值 = 被 pin，值就是 pin 的那一刻。
 *
 * 为什么不是布尔：置顶区要按它排序（后 pin 的在最上面），布尔还得另开一个键放时刻；
 * 取消置顶传 `null` 把键删掉 —— 与 `closedAt` 同一个范式，`BotRuntime.update` 把 null 当删除。
 * 时刻只由 UI 盖（`actions.setPinned`）：CLI / 手改 data 直接写 true 不算置顶。
 */
export function pinnedAtOf(chat: Chat): number | undefined {
    const raw = chat.pinnedAt;
    return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : undefined;
}

/** 这一行是不是被置顶了（只有任务有意义，见 `pinnedTasksOf`） */
export function isPinned(chat: Chat): boolean {
    return pinnedAtOf(chat) !== undefined;
}

/**
 * 被委派的子任务（`delegatedBy` 有父任务 id）：生命期与置顶都随父 —— 不能独立 pin；
 * 父任务 pin 时它跟着父任务挪进置顶区（缩进在父行下面，不单独占一条）。
 */
export function isDelegatedChild(chat: Chat): boolean {
    return chat.delegatedBy !== undefined;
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
export function formatClosedAgo(closedAt: number | undefined, now: number): string | undefined {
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
export function formatClock(at: number | undefined, now: number): string | undefined {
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
export function formatActivityAgo(at: number | undefined, now: number): string | undefined {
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
export function visibleInTree(chat: Chat): boolean {
    return !isClosed(chat);
}

/**
 * 项目树 / 未归属里该不该出现这一行 = `visibleInTree` **再去掉置顶的**。
 *
 * 置顶的任务从原位挪走（用户 2026-11-28 裁「去重」）：同一任务在树上出现两次会双高亮、
 * 两处 hover 动作各一份，而且「关掉它」这种动作两行都能点、看不出点的是哪个。
 * 归属改由置顶行上的项目 tag 认（与历史区同一个做法）。
 */
export function visibleInProjectTree(chat: Chat, chats: readonly Chat[] = []): boolean {
    // 子任务不能自己 pin（置顶跟父走）：旧数据里带了 pinnedAt 也留在树里，不能两头都不见
    if (!visibleInTree(chat) || (isPinned(chat) && !isDelegatedChild(chat))) return false;
    // 父任务被 pin 时整棵子树随父挪去置顶区 —— 子任务不能留在树里当根
    return !hasPinnedDelegationAncestor(chat, chats);
}

/** 委派祖先里有没有被 pin 的（子任务随父挪走，见 `visibleInProjectTree`） */
function hasPinnedDelegationAncestor(chat: Chat, chats: readonly Chat[]): boolean {
    if (chat.delegatedBy === undefined) return false;
    const byId = new Map(chats.map((item) => [item.id, item]));
    const seen = new Set<string>([chat.id]);
    let parentId: string | undefined = chat.delegatedBy;
    while (parentId !== undefined && !seen.has(parentId)) {
        seen.add(parentId);
        const parent = byId.get(parentId);
        if (parent === undefined) return false;
        if (isPinned(parent)) return true;
        parentId = parent.delegatedBy;
    }
    return false;
}

/**
 * 导航底部「历史任务」区的行：所有已关闭的任务，按关闭时刻倒序（最近关的在最上面）。
 * 没有 `closedAt` 的老数据垫底（当 0）—— 不给它们抢最近的位置。
 */
export function closedTasksOf(chats: Chat[]): Chat[] {
    return chats.filter(isClosed).sort((a, b) => (closedAtOf(b) ?? 0) - (closedAtOf(a) ?? 0));
}

/** 历史区的一行：`depth` 0 = 根行（父任务 / 独立任务），1+ = 委派子树缩进层级（同项目树口径） */
export interface HistoryRow {
    chat: Chat;
    depth: number;
}

/**
 * 历史区的行序：已关闭任务按关闭时刻倒序，**委派子任务缩进挂在父任务行下面**（不各自散成根行）。
 *
 * 父任务不在历史区（还开着 / 被删 / 老数据没边）时子任务兜底当根 —— 宁可平铺也不能把它藏没。
 * 成环（脏数据）用 `seen` 兜住，不会无限递归。
 */
export function historyRowsOf(chats: readonly Chat[]): HistoryRow[] {
    const closed = closedTasksOf([...chats]);
    const closedIds = new Set(closed.map((item) => item.id));
    const childrenOf = new Map<string, Chat[]>();
    const roots: Chat[] = [];
    for (const task of closed) {
        const parent = task.delegatedBy;
        if (parent !== undefined && parent !== task.id && closedIds.has(parent)) {
            const list = childrenOf.get(parent);
            if (list === undefined) childrenOf.set(parent, [task]);
            else list.push(task);
        } else {
            roots.push(task);
        }
    }
    const rows: HistoryRow[] = [];
    const seen = new Set<string>();
    const walk = (task: Chat, depth: number): void => {
        if (seen.has(task.id)) return;
        seen.add(task.id);
        rows.push({ chat: task, depth });
        for (const child of childrenOf.get(task.id) ?? []) walk(child, depth + 1);
    };
    for (const root of roots) walk(root, 0);
    // 成环的脏数据（互为父）：上面没有根可以起头 —— 剩下的当根铺完，不能把它们藏没
    for (const task of closed) walk(task, 0);
    return rows;
}

/**
 * 侧栏顶部「置顶」区的行：被 pin 的**任务**，按 pin 时刻倒序（最后 pin 的在最上面）。
 *
 * 三条口径：
 *   · 只收 `type === 'task'` —— pin 是对「这一件事」的惦记，项目本来就在树顶（2026-11-28 裁）；
 *   · 已关闭的**过滤掉**：关掉的任务归历史区。UI 这层过滤 + `setChatStatus` 落库时清
 *     `pinnedAt`，两处都做 —— 只靠落库那处，CLI 改状态就会留下一条看不见的 pin；
 *   · 没有 `pinnedAt` 的老数据自然不在里面（不需要迁移）。
 */
export function pinnedTasksOf(chats: Chat[]): Chat[] {
    return chats
        .filter(
            (chat) => chat.type === 'task' && !isClosed(chat) && isPinned(chat) && !isDelegatedChild(chat),
        )
        .sort((a, b) => (pinnedAtOf(b) ?? 0) - (pinnedAtOf(a) ?? 0));
}

/**
 * 批 11 / u43：置顶只对房（dir bot 房 / 内置房）生效 —— Work 的 pin 语义退场。
 * 返回被 pin 的**房间**（非 task），按 pin 时刻倒序。
 */
export function pinnedRoomsOf(chats: Chat[]): Chat[] {
    return chats
        .filter((chat) => chat.type !== 'task' && isPinned(chat))
        .sort((a, b) => (pinnedAtOf(b) ?? 0) - (pinnedAtOf(a) ?? 0));
}

/** dir bot 房当前聚焦的 Work 摘要（chat.list 的 focusWork 投影；没聚焦 = undefined） */
export interface FocusWorkRef {
    readonly id: string;
    readonly number: number;
    readonly title: string;
    readonly status: string;
}

export function focusWorkOf(chat: Chat): FocusWorkRef | undefined {
    const raw = (chat as unknown as Record<string, unknown>)['focusWork'];
    if (raw === null || typeof raw !== 'object') return undefined;
    const row = raw as Record<string, unknown>;
    if (typeof row['id'] !== 'string' || row['id'] === '') return undefined;
    return {
        id: row['id'],
        number: typeof row['number'] === 'number' ? row['number'] : 0,
        title: typeof row['title'] === 'string' ? row['title'] : row['id'],
        status: typeof row['status'] === 'string' ? row['status'] : 'open',
    };
}
