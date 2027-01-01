// pages.tsx —— 三个页模板 + 全部视图（**宿主侧装配**）。
//
// 这里只有**内容区**：导航不进模板 —— 它是全局层（跨页类型共享宽度与收起），住在
// App.tsx 的壳里。页模板回答的是「这一页除了导航还有什么、各自在哪、多大」。
//
// 区域一律用**概念 id** 声明（`conversation` / `detail` / `diag`），`slot` 只说位置。
// 所以「把详情从左侧挪到右侧」= 改一个 `slot`，插在 `detail` 里的 view 一行都不用动。
//
// 骨架按页类型定：同一个区域 id 在别的页里未必存在（这一页没有就没有条可收），
// 所以折叠入口只能长在区域自己身上 —— 不存在的区域没有条可收，也不该有开关。
//
// 2026-12-19 用户裁：任务页右侧的「会话资产（资产）」区删掉 —— 它是**预留的空态**
// （agent 侧还没有资产协议），白占一列宽度；以后真有产出协议再加回来。
//
// 第三个模板 `generic` 兜的不是「以后再说」，而是一个**安全边界**：`Chat.type` 是开放
// 字符串（`stock` 之类都可能出现），没有它时未知类型会掉进任务页。
// 未知类型只配一个只读信息卡（任务页 2026-12-16 起也没有任务详情了）。

import { Code2 } from 'lucide-react';
import * as React from 'react';
import { Button, DropdownMenuItem, Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@diy-agent/ui-shadcn';
import { flowView, specOfProject, type FlowCatalog, type FlowSettings } from '@diy-agent/protocol';
import {
    actions,
    addressOf,
    diy,
    EntityChatApp,
    navigate,
    ChatStatusBoard,
    WorkItemBoardView,
    WorkItemSourceToggle,
    setWorkApprovalMode,
    setWorkFlow,
    useAddress,
    useChats,
    useSelectedChat,
    ChaosPanel,
    chatTitle,
    jumpToAsk,
    type Chat,
} from '@diy-agent/entity-chat';
import { BotSideColumn } from './BotSideColumn';
import { WorkPlaceholderChat } from './WorkPlaceholderChat';
import { clearJumpAsk, useWorkView } from './workView';
import { openSource } from './SourceDialog';

import { useWb } from '@diy-agent/workbench-shell';
import { DIY_CHAT_COPY } from './chat-copy';
import { ConversationMenuItems } from './ConversationAreaBar';
import { CompactConfigView } from './CompactConfigView';
import { FlowTemplatesView } from './FlowTemplatesView';
import { MaintenanceView } from './MaintenanceView';
import { ModelConfigView } from './ModelConfigView';
import { ApprovalView } from './ApprovalView';
import { DocsMountsCard } from './DocsMountsCard';
import { area, definePage, defineView, type PageDef } from '@diy-agent/workbench-shell';
import { COST_PAGE } from './cost';
import { CostView } from './CostView';
import { SETTINGS_PAGE, SETTINGS_SECTIONS, sectionOf, visibleSettingsSections } from './settings';
import { STATUS_PAGE } from './status';
import { USAGE_PAGE } from './usage';
import { UpdateView } from './UpdateView';
import { UsageView } from './UsageView';

// ── 页模板：位置写死，尺寸可拖 ───────────────────────────────────────────────────
//
// `modes: ['tab']` = 这个区域锁定标签页（不给切换按钮）；不写 = 三种形态都允许。
// **每个区域都有头**（单击收起 / 双击最大化都长在它身上），但单 view 的区域不给形态菜单
// —— 一个 tab 的「标签页 / 折叠 / 格子」长得一模一样，点了没反应的菜单只是噪音。
// 现在只有 diag 有多个 view，所以只有它会真的出现那颗 `⋯`。

/**
 * 中心 = 主区域：每页必备，名字是这一页围绕什么组织（这里是对话）。
 *
 * 写成函数而不是常量：两个页模板各自拿一份**独立对象** —— 区域定义是模板的真源，
 * 共享同一份会让「以后某页给 center 加个字段」悄悄改到另一页。
 */
const conversation = () =>
    area('conversation', {
        slot: 'center',
        title: '对话',
        size: 'fr',
        min: 420,
        // 房间操作并进区域菜单（用户 2026-12-09：两个 `⋯` 合成一个）——长在区域标题栏右端
        menuItems: <ConversationMenuItems />,
    });

const taskPage = definePage({
    type: 'task',
    title: '任务',
    center: conversation(),
    // 两块附件：目标（左）/ 诊断（下）
    sides: [
        // 2026-12-16 u23：任务页不再有「任务详情」，左栏只剩目标（批次账本）；
        // 源码开关挂在区域标题栏右端（视图内部不再占一行）
        area('detail', { slot: 'left', title: '目标', size: 320, min: 240, bar: <WorkItemSourceToggle /> }),
        area('diag', { slot: 'bottom', title: '诊断', size: 200, min: 120, initial: 'collapsed' }),
    ],
});

export const projectPage = definePage({
    type: 'project',
    title: '项目',
    center: conversation(),
    sides: [
        area('detail', {
            slot: 'left',
            title: '项目信息',
            size: 320,
            min: 240,
            // 左栏区域菜单 ⋯ 的「显示源码」：按当前视图给工作列表 / 项目的原始数据（2026-12-30 用户）
            menuItems: <ProjectDetailMenuItems />,
        }),
        /*
         * 项目页**没有**右侧区（2026-12-06）。
         *
         * 它原先存在的唯一理由就是装工作流列表（2026-12-05 项目也能起 run，「没有落点」）；
         * 那个 view 现在住左栏（`task-workflows` 在两个页里都是 `detail`），右侧就空了 ——
         * 一块**没有任何 view 的区域**会渲染成永远的空白列，还会白占宽度。
         */
        area('diag', { slot: 'bottom', title: '诊断', size: 200, min: 120, initial: 'collapsed' }),
    ],
});

/**
 * 未知类型的兜底页：只给对话 + 只读信息卡（没有可写的面板）。
 *
 * 为什么值得单独一个模板，而不是「任务页 + 多判一次 type」：判定只有一处（下面
 * `pageFor`），详情区照旧只认 `page.type` —— 否则「哪一页该给可写面板」这件事就有两份
 * 判断（pageFor 一份、DetailArea 一份），迟早对不上。
 */
export const genericPage = definePage({
    type: 'generic',
    title: '房间',
    center: conversation(),
    sides: [
        area('detail', { slot: 'left', title: '房间信息', size: 320, min: 240 }),
        area('diag', { slot: 'bottom', title: '诊断', size: 200, min: 120, initial: 'collapsed' }),
    ],
});

/**
 * 设置页：只有 center，没有四边 —— 它的内容是**按段**换的（模型 / 角色）。
 *
 * 它不由房间派生（`pageFor` 不认识它）—— 但它是**真的页**，地址是 `/settings/<段>`
 * （`registerPage('settings')` + `navigate`，见 `App.tsx` 文件头）。所以：
 *   · 点左边导航里的房间 = 导航到房间地址，设置页自然就退出去了；
 *   · 浏览器后退回得去，链接贴得住，刷新回到设置页而不是跳回对话。
 * 这条区分很重要：设置不属于任何房间，删掉房间也不该把它带走。
 *
 * 段不是新的一套骨架（那会让「模型」和「角色」各一份偏好键），而是**同一个中心区域**
 * 里换内容：段在地址上（`SETTINGS_SECTIONS`），骨架不动。
 */
export const settingsPage = definePage({
    type: SETTINGS_PAGE,
    title: '设置',
    center: area('settings', { slot: 'center', title: '设置', size: 'fr', min: 480 }),
});

/**
 * 「所有房间」页（2026-11-29）：四颗 chat 状态计数的**第三级**。
 *
 * 为什么是真 page 而不是 Sheet：判据是可寻址 / 可刷新 / 可开第二个（见 `status.ts` 头注）。
 * 单区域页 —— 它只回答一件事「哪些房间在等你 / 出错 / 在跑 / 有未读，各有什么动作」。
 */
export const statusPage = definePage({
    type: STATUS_PAGE,
    title: '所有房间',
    center: area('rooms', { slot: 'center', title: '所有房间', size: 'fr', min: 480 }),
});

/**
 * 「用量花费」页（##49）：单区域 —— 它只回答一件事「钱花在哪、多少」。
 *
 * 与 `diy usage summary` 同一份数（都读 `turn_settlements.cost`）；这里不做二次计算。
 */
export const usagePage = definePage({
    type: USAGE_PAGE,
    title: '用量花费',
    center: area('usage', { slot: 'center', title: '用量花费', size: 'fr', min: 480 }),
});

/**
 * 「花费分析」页（#272）：单区域 —— 逐请求花费 / 缓存归因，替代原来的弹窗面板。
 *
 * 与「用量花费」/「所有房间」同一套骨架：可寻址（`/cost/all` / `/cost/global` / `/cost/chat/<id>`）、
 * 可刷新、可开第二个（docs/standards/design.md §6.5）。
 */
export const costPage = definePage({
    type: COST_PAGE,
    title: '花费分析',
    center: area('cost', { slot: 'center', title: '花费分析', size: 'fr', min: 480 }),
});


/**
 * 房间类型 → 页模板。**唯一一处**这个判断，别在别处再抄一份。
 *
 * `Chat.type` 是开放字符串（见 agent/protocol 的 Chat），所以必须有兜底：只认
 * `task` / `project`，其余一律 generic。
 */

/**
 * 房间类型 → 页模板。**唯一一处**这个判断，别在别处再抄一份。
 *
 * `Chat.type` 是开放字符串（见 agent/protocol 的 Chat），所以必须有兜底：只认
 * `task` / `project`，其余一律 generic。
 */
export function pageFor(type: string): PageDef {
    if (type === 'task') return taskPage;
    if (type === 'project') return projectPage;
    // worker / subbot 会话（`/chat/<sessionId>` 直达）：沿用项目页骨架 —— 左栏还是所属项目的 Works，中心是普通会话
    if (type === 'worker') return projectPage;
    return genericPage;
}

/** worker 房（ChatView）上的 projectId（chat.get 给的是摊平行） */
function workerProjectIdOf(chat: Chat): string {
    const value = (chat as unknown as Record<string, unknown>)['projectId'];
    return typeof value === 'string' ? value : '';
}

/** 会话模型面板里的「缺省模型」链接：跳到设置 → 模型页（模块级常量函数：引用稳定，不破 ComposerBar 的 memo） */
function openModelSettings(): void {
    navigate(SETTINGS_SECTIONS.model.address);
}

/** 上下文面板里的「压缩配置」入口：跳到设置 → 压缩页（保留轮次 / 触发线在那里改） */
function openCompactSettings(): void {
    navigate(SETTINGS_SECTIONS.compact.address);
}

// ── 视图 ────────────────────────────────────────────────────────────────────────

/**
 * 对话：只留主区。导航 / 详情 / 诊断各归自己的区域 —— 一个布局只该有一个真源。
 *
 * 以前还给 `EntityChatApp` 传 `onManageRoles`（面板底「全部设置 →」去机器人页）：
 * #809 删掉了出生模板、`bots` 设置段随之不存在，那个 prop 的调用方全数去掉了。
 */
/**
 * 共享聊天面开关（批 18 / u56 / u59）：**默认false**，走原来的 ShadcnSurface（格式完整、与 prod 一致）；
 * `?surface=shared` 才挂共享组件（AgentChatWorkspace + DiyAgentSurface）。
 * 2026-12-19 纠偏：之前 #1113 过早把默认切到共享面，共享面尚未补齐 legacy 的渲染细节
 * （过程组思考/工具行、模型 chip、发给回执、结算行结论按钮…）→ 默认漂移成问题格式；
 * 等共享面 parity 补齐并验收后再谈切默认。
 */
function sharedSurfaceOn(): boolean {
    if (typeof window === 'undefined') return false;
    try {
        return new URLSearchParams(window.location.search).get('surface') === 'shared';
    } catch {
        return false;
    }
}

function ChatBody() {
    const chat = useSelectedChat();
    const { jumpAskId, placeholderChat } = useWorkView();
    // 点「待答」：先切回 dir bot 会话（AskCard 只在它那儿），再重试跳转
    React.useEffect(() => {
        if (jumpAskId === null) return;
        let tries = 0;
        let timer: number | undefined;
        const attempt = (): void => {
            if (jumpToAsk(jumpAskId)) {
                clearJumpAsk();
                return;
            }
            tries += 1;
            if (tries < 40) timer = window.setTimeout(attempt, 50);
            else clearJumpAsk();
        };
        timer = window.setTimeout(attempt, 60);
        return () => {
            if (timer !== undefined) window.clearTimeout(timer);
        };
    }, [jumpAskId]);
    // #312 u2：没配置 worker 的 Work 点卡片 → 中间对话区显示禁用的占位聊天窗（告诉用户发生了什么），
    // 不导航到 worker 会话；只在当前确实是它所属的项目房时生效。
    if (
        placeholderChat !== null &&
        chat !== undefined &&
        chat.type === 'project' &&
        chat.id === placeholderChat.projectId
    ) {
        return <WorkPlaceholderChat placeholder={placeholderChat} />;
    }
    // worker 会话（`/chat/<sessionId>`）就是普通会话（同一套 EntityChatApp）——
    // 2026-12-30 用户：不要「← 返回 dir bot 会话」那条 bar（导航与工作视图都标了当前选中的 bot）。
    return (
        <div className="flex h-full min-h-0 flex-col">
            <div className="flex min-h-0 flex-1">
                <div className="flex min-h-0 min-w-0 flex-1 flex-col">
                    <div className="wb-chat min-h-0 flex-1">
                        <EntityChatApp
                            sidebar={false}
                            bar="host"
                            {...(sharedSurfaceOn() ? { surface: 'shared' as const } : {})}
                            onOpenModelSettings={openModelSettings}
                            onOpenCompactSettings={openCompactSettings}
                            emptyPrompt={DIY_CHAT_COPY.emptyPrompt}
                            placeholder={DIY_CHAT_COPY.placeholder}
                        />
                    </div>
                </div>
            </div>
        </div>
    );
}

/**
 * 执行视图（u30）：同一份会话的另一种看法——按轮的事件账本。
 *
 * 它和「对话」「产物」一样是**区域视图**（`defineView({ area: 'conversation' })`），
 * 所以标题栏自动出 tab，切 tab = 导航（后退 / 刷新 / 贴链接都免费）。
 *
 * 第一版不是这么做的：在手写的 `ViewTabs` 里存了一份模块 store，结果标题栏出现
 * 两组「对话」—— `对话|产物` + `对话|执行`（用户 2026-12-09 当场指出）。
 *
 * 账本里的内容是 span 属性，不是正文引用 —— 正文里的 `workitem:` 引用也不再导航（只给悬停卡片）。
 */
function TraceBody() {
    return (
        <div className="wb-chat">
            <EntityChatApp
                sidebar={false}
                bar="host"
                view="trace"
                onOpenModelSettings={openModelSettings}
                onOpenCompactSettings={openCompactSettings}
                emptyPrompt={DIY_CHAT_COPY.emptyPrompt}
                placeholder={DIY_CHAT_COPY.placeholder}
            />
        </div>
    );
}

/** debug：按 trace 的 span 树看这一轮的运行结构（只读，与执行看同一份 span） */
function DebugBody() {
    return (
        <div className="wb-chat">
            <EntityChatApp
                sidebar={false}
                bar="host"
                view="debug"
                onOpenModelSettings={openModelSettings}
                onOpenCompactSettings={openCompactSettings}
                emptyPrompt={DIY_CHAT_COPY.emptyPrompt}
                placeholder={DIY_CHAT_COPY.placeholder}
            />
        </div>
    );
}

/** 下次请求：估算下一次请求的上下文与相对上次实际请求的 diff（只读） */
function NextRequestBody() {
    return (
        <div className="wb-chat">
            <EntityChatApp
                sidebar={false}
                bar="host"
                view="next"
                onOpenModelSettings={openModelSettings}
                onOpenCompactSettings={openCompactSettings}
                emptyPrompt={DIY_CHAT_COPY.emptyPrompt}
                placeholder={DIY_CHAT_COPY.placeholder}
            />
        </div>
    );
}

/** 原始消息（u37）：模型真正读到的每条 message（含 vars 增量 / notify / 工具 / reasoning） */
function MessagesBody() {
    return (
        <div className="wb-chat">
            <EntityChatApp
                sidebar={false}
                bar="host"
                view="messages"
                onOpenModelSettings={openModelSettings}
                onOpenCompactSettings={openCompactSettings}
                emptyPrompt={DIY_CHAT_COPY.emptyPrompt}
                placeholder={DIY_CHAT_COPY.placeholder}
            />
        </div>
    );
}

/**
 * 设置页的内容：按地址第二段换（`/settings/model` ↔ `/settings/bots`）。
 *
 * 段在**地址**上而不是组件状态里：切段 = 导航，于是后退 / 刷新 / 贴链接全都不用额外写。
 * 顶上那排是段的入口（两个 tab），不是新壳 —— 骨架仍然是设置页那一个中心区域。
 */
function SettingsBody() {
    const address = useAddress();
    const section = sectionOf(address.id);
    return (
        <div className="flex h-full min-h-0 flex-col bg-background text-foreground">
            <div className="flex items-center gap-1 border-b border-border px-3 py-1.5 text-xs">
                {/* 列当前构建里真有内容的段（2026-12-21 起 `dev` 段 prod 也可见） */}
                {visibleSettingsSections().map((id) => {
                    const item = SETTINGS_SECTIONS[id];
                    return (
                        <button
                            key={item.id}
                            type="button"
                            onClick={() => navigate(addressOf(SETTINGS_PAGE, item.id))}
                            className={`rounded-md px-2 py-1 ${
                                section === item.id
                                    ? 'bg-primary/20 font-medium text-foreground ring-1 ring-primary/40'
                                    : 'text-muted-foreground hover:bg-muted/60'
                            }`}
                        >
                            {item.label}
                        </button>
                    );
                })}
            </div>
            <div className="min-h-0 flex-1">
                {section === 'maintenance' ? (
                    <MaintenanceView />
                ) : section === 'approval' ? (
                    <ApprovalView />
                ) : section === 'update' ? (
                    <UpdateView />
                ) : section === 'compact' ? (
                    <CompactConfigView />
                ) : section === 'flow' ? (
                    // 2026-12-25 用户裁：Loop 停用 —— 设置页 Loop 模式入口先注释掉（恢复时解回）
                    <FlowTemplatesView />
                ) : section === 'dev' ? (
                    // 故障注入（2026-12-06）：造模型请求的故障，验重试与「重试中」那一行。
                    // 2026-12-21 起 prod 也可达（不再按构建 / 环境门控）
                    <ChaosPanel />
                ) : (
                    <ModelConfigView />
                )}
            </div>
        </div>
    );
}

/**
 * 目标：WorkItem账本树（缩进列表），带一个「看源码」开关切到模型读到的 YAML 原文。
 *
 * 为什么树和源码在同一个视图里而不是两个 tab（2026-11-25 用户裁）：它们是同一份数据的
 * 两种读法 —— 一个是扫一眼，一个是核对模型输入。两个 tab 会让人以为有两份东西。
 */
/**
 * Work 级工作流条（2026-12-28 批退役后：flow 游标在 Work 上 `work_works.flow_current`）。
 *   · 普通态（flowId 为空）：显示「普通态」+「参与工作流」（选一条项目规范里的流 → 工作流态）；
 *   · 工作流态：当前流 + 顶部阶段条（done / current / pending）+ 推进 / 跳过 / 打回（更早阶段）；
 *     待评估（__assess__）→ 点一个阶段设为当前；右侧审批挡（Work 覆写 / 跟随全局）。
 */
function WorkflowBar({
    workId,
}: {
    workId: string;
}): React.JSX.Element | null {
    const chat = useSelectedChat();
    const chats = useChats();
    const [catalog, setCatalog] = React.useState<FlowCatalog | null>(null);
    const [settings, setSettings] = React.useState<FlowSettings | null>(null);
    const [busy, setBusy] = React.useState(false);
    const [picking, setPicking] = React.useState(false);
    const [picked, setPicked] = React.useState('');
    const [rejectTo, setRejectTo] = React.useState('');
    const [error, setError] = React.useState<string | null>(null);
    const [seq, setSeq] = React.useState(0);
    React.useEffect(() => {
        let alive = true;
        void Promise.all([diy.flows.list(), diy.flows.settings()]).then(
            ([nextCatalog, nextSettings]) => {
                if (!alive) return;
                setCatalog(nextCatalog);
                setSettings(nextSettings);
            },
            () => undefined,
        );
        return () => {
            alive = false;
        };
    }, [seq]);

    if (!chat || chat.type !== 'task') return null;
    const fields = chat as unknown as Record<string, unknown>;
    const flowId = typeof fields['flowId'] === 'string' && fields['flowId'] !== '' ? fields['flowId'] : null;
    const flowCurrent =
        typeof fields['flowCurrent'] === 'string' && fields['flowCurrent'] !== '' ? fields['flowCurrent'] : null;
    const approvalOverride =
        fields['approvalMode'] === 'auto' || fields['approvalMode'] === 'human' ? fields['approvalMode'] : null;
    const globalMode: 'auto' | 'human' = settings?.approvalMode ?? 'auto';
    const projectId = typeof fields['projectId'] === 'string' ? fields['projectId'] : '';
    const project = chats.find((item) => item.id === projectId) as unknown as Record<string, unknown> | undefined;
    // 三层生效：Work 覆写 → project bot 覆写 → 全局 → auto（与 resolveApprovalMode 同一口径）
    const projectApprovalOverride =
        project?.['approvalMode'] === 'auto' || project?.['approvalMode'] === 'human'
            ? (project['approvalMode'] as 'auto' | 'human')
            : null;
    const mode: 'auto' | 'human' = approvalOverride ?? projectApprovalOverride ?? globalMode;
    const spec =
        catalog === null
            ? undefined
            : specOfProject(
                  catalog,
                  typeof project?.['workSpecId'] === 'string' ? (project['workSpecId'] as string) : null,
              );
    const availableFlows = (catalog?.flows ?? []).filter(
        (item) => item.archived !== true && spec !== undefined && spec.flows.includes(item.id),
    );
    const flow = flowId === null ? undefined : catalog?.flows.find((item) => item.id === flowId);

    const updateFlow = (next: string | null): void => {
        setBusy(true);
        setError(null);
        void setWorkFlow(workId, next).then(
            () => {
                setBusy(false);
                setPicking(false);
                setSeq((n) => n + 1);
            },
            (cause: unknown) => {
                setBusy(false);
                setError(cause instanceof Error ? cause.message : String(cause));
            },
        );
    };
    const updateMode = (next: 'auto' | 'human' | null): void => {
        setBusy(true);
        setError(null);
        void setWorkApprovalMode(workId, next).then(
            () => setBusy(false),
            (cause: unknown) => {
                setBusy(false);
                setError(cause instanceof Error ? cause.message : String(cause));
            },
        );
    };
    const runFlow = (action: () => Promise<unknown>): void => {
        setBusy(true);
        setError(null);
        void action().then(
            () => {
                setBusy(false);
                void actions.refresh();
            },
            (cause: unknown) => {
                setBusy(false);
                setError(cause instanceof Error ? cause.message : String(cause));
            },
        );
    };

    const approvalRow = (
        <div className="ml-auto flex min-w-0 flex-wrap items-center gap-1" data-approval-mode={mode}>
            <span className="text-muted-foreground">审批</span>
            <Button
                size="xs"
                variant={mode === 'auto' ? 'default' : 'outline'}
                disabled={busy || mode === 'auto'}
                title="自动挡：agent 自行决定阶段推进（默认）"
                onClick={() => updateMode('auto')}
            >
                自动挡
            </Button>
            <Button
                size="xs"
                variant={mode === 'human' ? 'default' : 'outline'}
                disabled={busy || mode === 'human'}
                title="人参与：WorkItem 验收由人点"
                onClick={() => updateMode('human')}
            >
                人参与
            </Button>
            {approvalOverride === null ? null : (
                <Button
                    size="xs"
                    variant="ghost"
                    disabled={busy}
                    title={`清除任务覆写（跟随 project bot / 全局：${(projectApprovalOverride ?? globalMode) === 'auto' ? '自动挡' : '人接管'}）`}
                    onClick={() => updateMode(null)}
                >
                    跟随全局
                </Button>
            )}
        </div>
    );

    if (flowId === null || flow === undefined) {
        return (
            <div
                className="flex min-w-0 flex-wrap items-center gap-1.5 border-b border-border px-2 py-1.5 text-xs"
                data-workflow-bar="off"
            >
                <span className="text-muted-foreground">普通态</span>
                {picking ? (
                    <>
                        <Select
                            items={availableFlows.map((item) => ({ value: item.id, label: item.name }))}
                            value={picked}
                            onValueChange={(next) => setPicked(String(next))}
                        >
                            <SelectTrigger size="sm" className="w-36" aria-label="选工作流">
                                <SelectValue placeholder="选一条工作流" />
                            </SelectTrigger>
                            <SelectContent>
                                {availableFlows.map((item) => (
                                    <SelectItem key={item.id} value={item.id}>
                                        {item.name}
                                    </SelectItem>
                                ))}
                            </SelectContent>
                        </Select>
                        <Button size="xs" disabled={busy || picked === ''} onClick={() => updateFlow(picked)}>
                            进入工作流
                        </Button>
                        <Button size="xs" variant="ghost" onClick={() => setPicking(false)}>
                            取消
                        </Button>
                    </>
                ) : (
                    <Button
                        size="xs"
                        variant="outline"
                        disabled={busy || catalog === null || availableFlows.length === 0}
                        title={spec === undefined ? '项目还没有可用规范' : `项目规范：${spec.name}`}
                        onClick={() => {
                            setPicking(true);
                            setPicked(availableFlows[0]?.id ?? '');
                        }}
                    >
                        参与工作流
                    </Button>
                )}
                {error === null ? null : <span className="text-destructive">{error}</span>}
                {approvalRow}
            </div>
        );
    }

    const view = flowView(catalog, flowId, flowCurrent);
    const currentStep = view.steps.find((step) => step.id === view.current);
    const earlier = view.steps.filter((step) => view.current !== null && step.state === 'done');
    const others = availableFlows.filter((item) => item.id !== flowId);
    return (
        <div
            className="flex min-w-0 flex-col gap-1 border-b border-border px-2 py-1.5 text-xs"
            data-workflow-bar="on"
        >
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                <span className="font-medium">{flow.name}</span>
                {spec === undefined ? null : <span className="text-muted-foreground">{spec.name}</span>}
                {picking ? (
                    <>
                        <Select
                            items={others.map((item) => ({ value: item.id, label: item.name }))}
                            value={picked}
                            onValueChange={(next) => setPicked(String(next))}
                        >
                            <SelectTrigger size="sm" className="w-36" aria-label="切换工作流">
                                <SelectValue placeholder="选工作流" />
                            </SelectTrigger>
                            <SelectContent>
                                {others.map((item) => (
                                    <SelectItem key={item.id} value={item.id}>
                                        {item.name}
                                    </SelectItem>
                                ))}
                            </SelectContent>
                        </Select>
                        <Button size="xs" disabled={busy || picked === ''} onClick={() => updateFlow(picked)}>
                            切换
                        </Button>
                        <Button size="xs" variant="ghost" onClick={() => setPicking(false)}>
                            取消
                        </Button>
                    </>
                ) : (
                    <>
                        <Button
                            size="xs"
                            variant="ghost"
                            disabled={busy || others.length === 0}
                            onClick={() => {
                                setPicked(others[0]?.id ?? '');
                                setPicking(true);
                            }}
                        >
                            切换工作流
                        </Button>
                        <Button
                            size="xs"
                            variant="ghost"
                            disabled={busy}
                            onClick={() => updateFlow(null)}
                            title="回到普通态（账本照常，不按阶段走）"
                        >
                            返回普通态
                        </Button>
                    </>
                )}
                {error === null ? null : <span className="text-destructive">{error}</span>}
                {approvalRow}
            </div>
            <div className="flex min-w-0 flex-wrap items-center gap-1">
                {view.steps.map((step, index) => (
                    <button
                        key={step.id}
                        type="button"
                        disabled={busy}
                        title={step.hint ?? step.title}
                        onClick={() => {
                            if (view.assess) runFlow(() => diy.flows.assess(workId, step.id));
                        }}
                        className={`rounded-md border px-1.5 py-0.5 ${
                            step.state === 'current'
                                ? 'border-foreground/30 bg-foreground/10 text-foreground'
                                : step.state === 'done'
                                  ? 'border-border text-muted-foreground'
                                  : 'border-border text-muted-foreground hover:bg-muted'
                        }`}
                    >
                        {step.state === 'done' ? '✓ ' : step.state === 'current' ? '→ ' : '○ '}
                        {String(index + 1)}. {step.title}
                    </button>
                ))}
                {view.assess ? <span className="text-amber-500">待评估：点一个阶段设为当前</span> : null}
                {!view.assess && view.current !== null ? (
                    <>
                        <Button
                            size="xs"
                            variant="outline"
                            disabled={busy}
                            data-flow-advance
                            title="当前阶段做完 → 下一阶段"
                            onClick={() => runFlow(() => diy.flows.advance(workId))}
                        >
                            推进
                        </Button>
                        <Button
                            size="xs"
                            variant="ghost"
                            disabled={busy}
                            data-flow-skip
                            title="这步不做 → 跳过"
                            onClick={() => runFlow(() => diy.flows.skip(workId))}
                        >
                            跳过
                        </Button>
                    </>
                ) : null}
                {!view.assess && earlier.length > 0 ? (
                    <>
                        <Select
                            items={earlier.map((step) => ({ value: step.id, label: step.title }))}
                            value={rejectTo}
                            onValueChange={(next) => setRejectTo(String(next))}
                        >
                            <SelectTrigger size="sm" className="w-28" aria-label="打回到">
                                <SelectValue placeholder="打回到…" />
                            </SelectTrigger>
                            <SelectContent>
                                {earlier.map((step) => (
                                    <SelectItem key={step.id} value={step.id}>
                                        {step.title}
                                    </SelectItem>
                                ))}
                            </SelectContent>
                        </Select>
                        <Button
                            size="xs"
                            variant="ghost"
                            disabled={busy || rejectTo === ''}
                            data-flow-reject
                            onClick={() => runFlow(() => diy.flows.reject(workId, rejectTo))}
                        >
                            打回
                        </Button>
                    </>
                ) : null}
                {view.current === null ? <span className="text-muted-foreground">已走完</span> : null}
                {currentStep === undefined ? null : (
                    <span className="text-muted-foreground">当前：{currentStep.title}</span>
                )}
            </div>
        </div>
    );
}

function WorkItemsBody() {
    const chat = useSelectedChat();
    if (!chat) return <Empty>没有选中房间</Empty>;
    return (
        <div className="wb-fill flex flex-col">
            {chat.type === 'task' && <WorkflowBar workId={chat.id} />}
            <div className="min-h-0 flex-1">
                <WorkItemBoardView chat={chat} />
            </div>
        </div>
    );
}

/**
 * 房间信息（项目页 / 未知类型页共用）：id / type / 域字段长什么样 —— 只读。
 *
 * 2026-12-11 u248：`chat.data` 那一层已经没了（域字段摊在行上），所以这里把骨架三样
 * （id / type / members）去掉，剩下的全是域字段 —— 调试时想知道「这行到底带了什么」看它。
 */
function InfoCard({ chat }: { chat: Chat }) {
    const { id: _id, type: _type, botId: _botId, ...fields } = chat;
    const data = Object.entries(fields);
    return (
        <div className="wb-info">
            <dl>
                <dt>id</dt>
                <dd>{chat.id}</dd>
                <dt>type</dt>
                <dd>{chat.type}</dd>
            </dl>
            <div className="wb-info-title">data</div>
            {data.length === 0 ? (
                <div className="wb-empty">（空）</div>
            ) : (
                <dl>
                    {data.map(([key, value]) => (
                        <div key={key} className="wb-info-row">
                            <dt>{key}</dt>
                            <dd>{typeof value === 'string' ? value : JSON.stringify(value)}</dd>
                        </div>
                    ))}
                </dl>
            )}
        </div>
    );
}

/**
 * 详情区：只给项目页 / 未知类型页一个只读信息卡。
 *
 * 2026-12-16 u23 用户裁：「彻底删除任务详情、相关任务等字段，把任务简化成 chat 聊天的概念」——
 * 任务页不再有详情视图，只有对话 + 目标（批次账本）；信息卡只留给非任务房间。
 */
function DetailArea() {
    const chat = useSelectedChat();
    if (!chat) return <Empty>没有选中房间</Empty>;
    return (
        <>
            {/* 项目页：文档挂载（2026-12-22 批 10）—— 挂载目录 → vars.docs 文档树 */}
            {chat.type === 'project' ? <DocsMountsCard projectId={chat.id} /> : null}
            <InfoCard chat={chat} />
        </>
    );
}

/** 诊断：这一页是谁、区域怎么开、偏好在哪 —— 排错时第一眼要看的东西 */
function DiagArea() {
    const api = useWb();
    const chat = useSelectedChat();
    return (
        <div className="wb-info">
            <dl className="wb-kv">
                <dt>页类型</dt>
                <dd>{api.page.type}</dd>
                <dt>房间</dt>
                <dd>{chat?.id ?? '—'}</dd>
                <dt>偏好键</dt>
                <dd>
                    <code>workbench:{api.page.type}</code>
                </dd>
                <dt>骨架</dt>
                <dd>5 个固定槽位（center + 四边），见 src/workbench/pages.tsx</dd>
            </dl>
            <div className="wb-info-title">区域（概念 id @ 槽位）</div>
            <dl className="wb-kv">
                {api.page.areas.map((def) => (
                    <div key={def.id} className="wb-info-row">
                        <dt>
                            <code>{def.id}</code>
                            {def.slot === 'center' ? ' · 主区域' : ''}
                        </dt>
                        <dd>{def.slot}</dd>
                    </div>
                ))}
            </dl>
            <p className="wb-dim">
                区域的开合、形态、选中的 tab、拖过的尺寸存在上面那个键里；<b>位置</b>不在 —— 骨架在模板里写死。
            </p>
        </div>
    );
}

/** 说明：为什么骨架是固定的（这是模型本身，不是「还没做」） */
function GuideArea() {
    return (
        <div className="wb-info">
            <div className="wb-info-title">这套工作台的规则</div>
            <ul className="wb-rules">
                <li>
                    <b>骨架固定 5 个槽位</b>：center + 上下左右。不能拖换位置、不能分、不能浮动。
                    尺寸只能沿着槽位边界拖（双击复位）。
                </li>
                <li>
                    <b>center 就是主区域</b>：每页必备、永远展开、不参与收起 —— 收起它等于把这一页收没了。
                    四边放的都是它的附件。
                </li>
                <li>
                    <b>区域的身份是概念 id，不是方位</b>：插 view / 接插件一律按 id（<code>detail</code>、
                    <code>diag</code>…），不按 <code>left</code> 这样的位置 —— 位置会变，概念不会。
                </li>
                <li>
                    <b>视图不可关闭、不可搬</b>：它声明自己在哪个区域的哪，就只在那儿。
                </li>
                <li>
                    <b>只有四边能收起，两种表现方式</b>：标题栏两端放区域图标（收起 = 不占位，空间给 center）；
                    也可以换成「折叠成一条」—— 区域自己收成竖条 / 横条，位置还在。
                </li>
                <li>
                    <b>区域里多个视图时，摆法可配</b>：标签页 / 折叠 / 格子，只换摊开方式，不动骨架。
                </li>
            </ul>
            <p className="wb-dim">每个区域都有头（单击收起 / 双击最大化）；单个视图的区域不给形态菜单。</p>
        </div>
    );
}

function Empty({ children }: { children: string }) {
    return <div className="wb-empty">{children}</div>;
}

/**
 * 项目页左栏（工作 / 项目信息）区域菜单的额外项：「显示源码」——按当前看的视图给原始数据：
 *   · 工作视图 → 整个工作列表（works.list 的原始行）
 *   · 项目信息视图 → 项目这一行（chat.get 的原始行）
 */
function ProjectDetailMenuItems(): React.JSX.Element | null {
    const chat = useSelectedChat();
    const api = useWb();
    if (chat === undefined || chat.type !== 'project') return null;
    const active = api.activeOf('detail');
    if (active === 'works') {
        return (
            <DropdownMenuItem
                onClick={() =>
                    openSource({
                        title: `工作源码 · ${chatTitle(chat)}`,
                        load: () => diy.works.list({ projectId: chat.id }),
                    })
                }
            >
                <Code2 className="size-3.5" />
                显示源码
            </DropdownMenuItem>
        );
    }
    if (active === 'detail') {
        return (
            <DropdownMenuItem
                onClick={() =>
                    openSource({
                        title: `项目源码 · ${chatTitle(chat)}`,
                        load: () => diy.chat.get(chat.id),
                    })
                }
            >
                <Code2 className="size-3.5" />
                显示源码
            </DropdownMenuItem>
        );
    }
    return null;
}

/** 项目页左栏「工作」视图（u64）：原 ChatBody 里的 BotSideColumn 搬进 viewset */
function ProjectWorksView(): React.JSX.Element {
    const chat = useSelectedChat();
    const chats = useChats();
    // worker 会话页（`/chat/<sessionId>`）也用项目页骨架：左栏展示它所属项目的 Works
    const projectChat =
        chat?.type === 'project'
            ? chat
            : chat?.type === 'worker'
              ? chats.find((item) => item.type === 'project' && item.id === workerProjectIdOf(chat))
              : undefined;
    if (projectChat === undefined) return <Empty>没有选中项目</Empty>;
    return <BotSideColumn chat={projectChat} />;
}

/**
 * 导航栏点 bot / subbot 时用（2026-12-31 Work #311）：把项目页左栏切到「工作」视图，
 * 并确保左栏区域是展开的 —— 否则卡片不在屏上，下面的 BotSideColumn 也挂载不出来。
 */
export function ensureWorksViewVisible(api: {
    activeOf: (areaId: string) => string | undefined;
    setActive: (areaId: string, viewId: string) => void;
    isOpen: (areaId: string) => boolean;
    toggleArea: (areaId: string) => void;
}): void {
    if (api.activeOf('detail') !== 'works') api.setActive('detail', 'works');
    if (!api.isOpen('detail')) api.toggleArea('detail');
}

export const wbViews = [
    // 项目页左栏「工作」视图（u64，2026-12-28）：Works 卡片（待验收卡排最上面高亮）；排在 detail 之前 = 默认选中
    defineView({
        id: 'works',
        title: '工作',
        placement: { project: { area: 'detail' } },
        render: () => <ProjectWorksView />,
    }),
    defineView({
        id: 'workItems',
        title: '目标',
        placement: { task: { area: 'detail' } },
        render: () => <WorkItemsBody />,
        // 正文里的 `#41` 点一下 → 滚到那张卡并闪边（不改展开 / 聚焦；2026-12-12 用户裁）
        locate: (target) => {
            if (target.kind !== 'workitem') return false;
            const card = document.querySelector<HTMLElement>(`[data-workitem-id="${CSS.escape(target.id)}"]`);
            if (card === null) return false;
            card.scrollIntoView({ block: 'center', behavior: 'smooth' });
            card.classList.add('ring-2', 'ring-amber-400');
            window.setTimeout(() => card.classList.remove('ring-2', 'ring-amber-400'), 1600);
            return true;
        },
    }),
    // 详情只在项目页 / 未知类型页给只读信息卡（任务页 2026-12-16 u23：没有任务详情了）
    defineView({
        id: 'detail',
        title: '项目信息',
        placement: {
            project: { area: 'detail' },
            generic: { area: 'detail' },
        },
        render: () => <DetailArea />,
    }),
    defineView({
        id: 'chat',
        title: '对话',
        placement: {
            task: { area: 'conversation' },
            project: { area: 'conversation' },
            generic: { area: 'conversation' },
        },
        render: () => <ChatBody />,
    }),
    // 执行：同一份会话的「运行机制」看法（u30）。排行末位：对话仍是打开房间时选中的那个。
    defineView({
        id: 'trace',
        title: '执行',
        placement: {
            task: { area: 'conversation' },
            project: { area: 'conversation' },
            generic: { area: 'conversation' },
        },
        render: () => <TraceBody />,
    }),
    // debug：按 trace 的 span 树看事件流（父子关系：轮 → 步骤 → 请求 / 工具，read_image 下挂视觉请求）
    defineView({
        id: 'debug',
        title: 'debug',
        placement: {
            task: { area: 'conversation' },
            project: { area: 'conversation' },
            generic: { area: 'conversation' },
        },
        render: () => <DebugBody />,
    }),
    // 下次请求：预估下一次要发出去的上下文 + 与上次实际请求的 diff（只读、不发送）
    defineView({
        id: 'next-request',
        title: '下次请求',
        placement: {
            task: { area: 'conversation' },
            project: { area: 'conversation' },
            generic: { area: 'conversation' },
        },
        render: () => <NextRequestBody />,
    }),
    // 原始消息（u37）：模型真正读到的每条 message 原文（含 vars 增量 / notify / 工具 / reasoning）
    defineView({
        id: 'messages',
        title: '原始消息',
        placement: {
            task: { area: 'conversation' },
            project: { area: 'conversation' },
            generic: { area: 'conversation' },
        },
        render: () => <MessagesBody />,
    }),
    defineView({
        id: 'diag',
        title: '诊断',
        placement: {
            task: { area: 'diag' },
            project: { area: 'diag' },
            generic: { area: 'diag' },
        },
        render: () => <DiagArea />,
    }),
    // 设置页（写面在 entity-chat 的 `modelConfig` / `roles`，页面本体的观感照 demo）。
    // 中心区域里按地址第二段换内容 —— 见 `SettingsBody`。
    defineView({
        id: 'settings',
        title: '设置',
        placement: { [SETTINGS_PAGE]: { area: 'settings' } },
        render: () => <SettingsBody />,
    }),
    // 「所有房间」：与标题栏四颗同构的四类列表 + 批量动作（取消 ask / 继续 / 已读）
    defineView({
        id: 'rooms',
        title: '所有房间',
        placement: { [STATUS_PAGE]: { area: 'rooms' } },
        render: () => <ChatStatusBoard />,
    }),
    // 用量花费（##49）：合计 + 四维分桶表；数据与 `diy usage summary` 同一份数
    defineView({
        id: 'usage',
        title: '用量花费',
        placement: { [USAGE_PAGE]: { area: 'usage' } },
        render: () => <UsageView />,
    }),
    // 花费分析（#272）：逐请求花费与缓存归因（原弹窗面板 → 普通 page）
    defineView({
        id: 'cost',
        title: '花费分析',
        placement: { [COST_PAGE]: { area: 'cost' } },
        render: () => <CostView />,
    }),
    defineView({
        id: 'guide',
        title: '规则',
        placement: {
            task: { area: 'diag' },
            project: { area: 'diag' },
            generic: { area: 'diag' },
        },
        render: () => <GuideArea />,
    }),
];
