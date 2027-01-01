// App.tsx —— 工作台壳：**标题栏**（整宽，横跨导航）+ **全局层**（导航）+ **页层**（固定骨架）。
//
// 层级（2026-11-23 定）：标题栏指挥包括导航在内的所有区域，所以它在最外层、整宽；
// 导航是全局的 —— 它不属于任何一页，宽度与收起跨页类型共享。
// 页层才是「骨架固定 + area 内形态可配」的区域树。把导航塞进页模板会带来两个问题：
//   1. 切页类型时它跟着重排（任务页收起了、项目页又展开），用户会以为坏了；
//   2. Sidebar 自带宽度拖拽与按钮（localStorage `entity-chat:sidebar-width`），
//      与骨架里区域的尺寸（`workbench:<pageType>.sizes`）是两套真源 —— 它不属于任何一页。
//
// 标题栏（`window.tsx` 的 `Window`）**永远在**（两种把手形态下都在），是区域开合唯一的写入口。
// 它**不认识 page**：里面摆什么由「贡献」装配（本文件的全局按钮 + 页自己算的区域开关）：
//   · `bar`   —— 收起 = 不占位，只能从标题栏换回来；
//   · `strip` —— 收起 = 留一条，就地可点（单击展开 / 双击最大化）。
// 只换「收起来长什么样」，共用同一份开合状态 —— 所以随时可以切、状态不丢。
//
// 导航自己的收起按钮已删（u72，与小把手冲突）：收起/展开归侧栏边缘下把手与 ⌘B；标题栏左端那颗做的是同一件事。

import {
    ChaosDock,
    JobsPanel,
    DialogsProvider,
    Sidebar,
    navigate,
    chatTitle,
    entityAddressOf,
    setLocator,
    useAddress,
    useLoaded,
    useModelSetup,
    nextNavMode,
    type NavMode,
    CostAlertBanner,
    useChatDialogs,
    useChatDialogsContext,
    useChats,
    useSelectedChat,
    Modal,
} from '@diy-agent/entity-chat';
import { defineTool, usePageBridge, type PageCapabilityDefinition, type PageConfirmRequest } from '@diy-agent/agent-ui';
import { Button } from '@diy-agent/ui-shadcn';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import '../index.css';
import '@diy-agent/workbench-shell/theme.css';

import {
    readSemanticSnapshot,
    ShellFrame,
    useChrome,
    usePageWorkbench,
    Window,
    Workbench,
    type PageDef,
    type WindowContribution,
} from '@diy-agent/workbench-shell';

import { domChaos } from '../lib/dom-chaos';
import { AlertNotifier } from './AlertNotifier';
import { useAssistantEval } from './assistantEval';
import { useChaosOpenSignal } from './chaosOpen';
import { SwipeTuningPanel } from './SwipeTuningPanel';
import { globalContributions } from './global';
import { PageAssistant } from './PageAssistant';
import { costPage, ensureWorksViewVisible, pageFor, settingsPage, statusPage, usagePage, wbViews } from './pages';
import { COST_PAGE, costAddressOf } from './cost';
import { SETTINGS_ADDRESS, SETTINGS_PAGE, SETTINGS_SECTIONS } from './settings';
import { RecoveryNotice } from './RecoveryNotice';
import { SourceDialogHost } from './SourceDialog';
import { STATUS_PAGE } from './status';
import { USAGE_PAGE } from './usage';
import { useThemeBootstrap } from './ThemePicker';
import { useGlobalOpenWorker, useWorkView } from './workView';

// ── 全局层：导航 ───────────────────────────────────────────────────────────────

/** 导航的开关（全局层持有）—— 标题栏上的那颗按钮由这里当贡献注册，window 不认识它 */
interface NavState {
    open: boolean;
    toggle: () => void;
    /** 导航态（pin 按钮切换）：固定 / 悬浮 */
    mode: NavMode;
    cycleMode: () => void;
}

const NAV_MODE_KEY = 'workbench:nav-mode';
const NAV_MODES: readonly NavMode[] = ['pinned', 'hover-float'];

function loadNavMode(): NavMode {
    try {
        const raw = localStorage.getItem(NAV_MODE_KEY);
        return NAV_MODES.includes(raw as NavMode) ? (raw as NavMode) : 'pinned';
    } catch {
        return 'pinned';
    }
}

const NAV_OPEN_KEY = 'workbench:nav-open';

/** 导航展开宽度的提示（与 entity-chat Sidebar 的 localStorage 键同一份；手势恢复时 DOM 量不到宽度用） */
const NAV_WIDTH_KEY = 'entity-chat:sidebar-width';
function loadNavWidthHint(): number {
    try {
        const raw = Number(localStorage.getItem(NAV_WIDTH_KEY));
        if (Number.isFinite(raw) && raw > 0) return Math.min(520, Math.max(200, Math.round(raw)));
    } catch {
        /* 存储不可用：用缺省 */
    }
    return 256;
}

/** 缺省展开：第一次进来总得看见房间列表 */
function loadNavOpen(): boolean {
    try {
        return localStorage.getItem(NAV_OPEN_KEY) !== '0';
    } catch {
        return true;
    }
}

/**
 * 导航（真侧栏：项目 / 任务 / 未归属 + 新建 / 设置）。
 *
 * `widthMode` 用缺省的 `own`：宽度与右缘手柄归 Sidebar 自己（键 `entity-chat:sidebar-width`），
 * 收起态是 28px 图标列（批 26 从 56 减半）。它**不参与**页层的骨架 —— 见文件头。
 */
// ── 模型配置的横幅 ─────────────────────────────────────────────────

/** 顶部横幅：这个实例的模型配置**不全**（没 model.yaml / 缺目录快照）。 */
function ModelConfigBanner({ onConfigure }: { onConfigure?: () => void }) {
    const setup = useModelSetup();
    // 首屏之前 store 里是「正常」（见 store 的初始值）：没问过服务端就不指控
    if (setup.configured && !setup.snapshotMissing) return null;
    return (
        <div className="wb-banner" role="status">
            <span className="wb-banner-title">模型配置不全</span>
            {setup.configured ? null : (
                <span>
                    没有 model.yaml（<code>{setup.modelConfigPath}</code>）—— 不会去别处找
                </span>
            )}
            {setup.snapshotMissing ? (
                <span>
                    缺目录快照 <code>data/models.dev.json</code>（标准 provider 全没有规格）
                </span>
            ) : null}
            {/* 出口必须在本应用内：发布产物没有仓库脚本（scripts/ 不随包发），
                给用户指 `./scripts/…` 等于死路一条。设置页写 model.yaml / 拉快照都已支持。 */}
            <span className="wb-banner-hint">
                {setup.configured ? '设置 → 模型 里拉一次目录快照' : '设置 → 模型 里填 provider 与 key（写到那份文件）'}
            </span>
            {onConfigure === undefined ? null : (
                <button className="wb-banner-action" onClick={onConfigure}>
                    去配置 →
                </button>
            )}
        </div>
    );
}

function NavRail({ nav }: { nav: NavState }) {
    const dialogs = useChatDialogsContext();

    return (
        <Sidebar
            open={nav.open}
            onToggle={nav.toggle}
            navMode={nav.mode}
            onCycleNavMode={nav.cycleMode}
            onCreateProject={dialogs.openProject}
            onCreateWork={dialogs.openWork}
            onRequestDelete={dialogs.requestDelete}
            // `onOpenSettings` **不传**：设置入口只在标题栏右端一处（原来侧栏底部还有
            // 一颗，两边做同一件事，留在左下角只会让人犹豫点哪个）
        />
    );
}

// ── 页实例 ────────────────────────────────────────────────────────────────────

/**
 * 标题栏右侧那排区域按钮的**固定清单**（跨页共用）。
 *
 * 为什么在 app 里而不是壳里：任务页 / 项目页各自 2 块，而「切页时按钮不跳」是 diy 的
 * 产品决定（2026-11-30 用户裁），不是布局层的通则。壳只提供覆盖口，值由 app 给。
 */
// 导出给测试：它和页模板的区域 id 必须对得上 —— 对不上时按钮会说
// 「「资产」不属于这一页」，点了没反应（2026-12-05 真机踩到过）。
// 2026-12-19：`assets` 那颗随任务页右侧区一起删了（会话资产是空态占位）。
export const AREA_SLOTS = [
    { id: 'detail', title: '详情' },
    { id: 'diag', title: '诊断' },
] as const;

function PageTitle({ fallback }: { fallback: string | null }): React.ReactNode {
    return fallback;
}

/**
 * 当前页面/视图 → 混沌注入框的 `view` key（与服务端预设的 `views` 字段对齐）：
 *   · 房间页：`room:` + 会话区当前 view id（chat / trace / next-request）
 *   · 设置 / 所有房间 / 用量：`settings:<段>` / `status:<段>` / `usage:<段>`
 */
function chaosViewOf(pageType: string, id: string, conversationView: string | undefined): string {
    if (pageType === SETTINGS_PAGE) return `settings:${id === '' ? 'model' : id}`;
    if (pageType === STATUS_PAGE) return `status:${id === '' ? 'all' : id}`;
    if (pageType === USAGE_PAGE) return `usage:${id === '' ? 'all' : id}`;
    if (pageType === COST_PAGE) return `cost:${id === '' ? 'all' : id}`;
    return `room:${conversationView ?? 'chat'}`;
}

/**
 * 一页 = 标题栏 + 导航 + 固定骨架。`key` 由外部按 page.type 给 —— 换页类型 = 换一份偏好。
 *
 * `global` / `chrome` 都由壳持有并向下一层传：标题栏的全局按钮不属于任何一页，
 * 收起形态又是**窗口**的偏好（跨页共享）。页只多贡献一件东西：这一页有哪些可收起的区域。
 */
function PageShell({
    page,
    nav,
    global,
    chrome,
    onChromeChange,
}: {
    page: PageDef;
    nav: NavState;
    global: readonly WindowContribution[];
    chrome: ReturnType<typeof useChrome>[0];
    onChromeChange: (chrome: ReturnType<typeof useChrome>[0]) => void;
}) {
    const api = usePageWorkbench(page, wbViews);
    const address = useAddress();
    const { botFocus } = useWorkView();
    // 导航栏点了 bot / subbot：先确保左栏停在「工作」视图且展开（卡片定位/聚焦由 BotSideColumn 做）
    useEffect(() => {
        if (botFocus === null || page.type !== 'project') return;
        ensureWorksViewVisible(api);
    }, [botFocus, page.type, api]);
    const chaosView = chaosViewOf(page.type, address.id, api.activeOf('conversation'));
    const chaosOpenSignal = useChaosOpenSignal();
    // 正文里的 `#41` / `##23` 走 workbench 的定位能力（2026-12-12：替代 window 事件约定）
    useEffect(() => {
        setLocator((target) => api.locate(target));
        return () => setLocator(undefined);
    }, [api]);
    // 标题栏中间那颗字是**业务**（当前房间名）：壳不认识它，由这里算好递进去
    const chat = useSelectedChat();
    return (
        <>
            <Workbench
                api={api}
                views={wbViews}
                navRail={<NavRail nav={nav} />}
                // 批 32：导航作为最左一档参与横向滑动收栏（悬浮态导航无占位可收，不参与）
                navLane={
                    nav.mode === 'pinned'
                        ? {
                              open: nav.open,
                              onOpenChange: (next) => {
                                  if (nav.open !== next) nav.toggle();
                              },
                              collapsedWidth: 28,
                              widthHint: loadNavWidthHint(),
                          }
                        : undefined
                }
                global={global}
                chrome={chrome}
                onChromeChange={onChromeChange}
                title={<PageTitle fallback={chat === undefined ? null : chatTitle(chat)} />}
                areaSlots={AREA_SLOTS}
                // 标题栏正下方的提示条（2026-12-08）：壳负责位置，内容由它自己算。
                // 「我们破坏缓存（bug）」横幅在恢复提示之上（2026-12-21 用户：小红点太隐蔽）。
                notice={
                    <>
                        {chat === undefined ? null : <CostAlertBanner chat={chat} />}
                        <RecoveryNotice />
                    </>
                }
            />
            {/* 模拟测试面板（按当前页面 view 筛预设 + 分类过滤；含通知/监控值模拟）；入口在助手标题栏「⋯」菜单（批 26 u68） */}
            <ChaosDock view={chaosView} localChaos={domChaos} hideLauncher openSignal={chaosOpenSignal} />
        </>
    );
}

function Host() {
    const address = useAddress();
    const chat = useSelectedChat();
    const chats = useChats();
    const loaded = useLoaded();
    const dialogs = useChatDialogs();
    const chaosOpenSignal = useChaosOpenSignal();

    /**
     * 看的是设置页还是某个房间 —— **从地址推**，不另存一份状态。
     *
     * 模型配置是「这个实例能不能开工」的前置，它必须在**没有房间**时也能进
     * （全新数据根、model.yaml 还没写），所以它是页、不是房间的附属物。
     */
    const isSettings = address.page === SETTINGS_PAGE;
    /** 「所有房间」页 —— 标题栏那颗按钮据此高亮（代表当前页） */
    const isStatus = address.page === STATUS_PAGE;
    /** 「用量花费」页（##49）：标题栏那颗按钮据此高亮，与「所有房间」同一套表达 */
    const isUsage = address.page === USAGE_PAGE;
    /** 「花费分析」页（#272）：标题栏金额入口的主目标（弹窗已改成真 page） */
    const isCost = address.page === COST_PAGE;

    /** 在设置页时 `useSelectedChat()` 是空的 —— 齿轮要「返回对话」就得知道回到哪一间 */
    // 必须是 state 而不是 ref：`backTo` 要参与渲染（菜单项的目标房间），在 render 期读 `ref.current`
    // 正是 React Compiler 报的 `Cannot access refs during render` —— 而且 ref 变了不触发重渲染，
    // 「进设置页 → 齿轮返回」会拿到上一次渲染时的旧房间。state 的这次额外渲染只在切房间时发生。
    const [lastChatId, setLastChatId] = useState<string>('');
    const chatId = chat?.id;
    useEffect(() => {
        if (chatId !== undefined) setLastChatId(chatId);
    }, [chatId]);
    const backTo = chats.find((item) => item.id === lastChatId) ?? chats[0];

    // 导航的开关提到了壳这一层：标题栏左端要放它的按钮，而标题栏是整宽的一条
    const [open, setOpen] = useState(loadNavOpen);
    // 导航态（pin 按钮）：固定（当前式）/ 悬浮（hover 展开浮在页面上不占位）
    const [navMode, setNavMode] = useState<NavMode>(loadNavMode);

    useEffect(() => {
        try {
            localStorage.setItem(NAV_OPEN_KEY, open ? '1' : '0');
        } catch {
            /* 存储不可用：本次运行仍然生效，只是下次回到展开 */
        }
    }, [open]);

    useEffect(() => {
        try {
            localStorage.setItem(NAV_MODE_KEY, navMode);
        } catch {
            /* 存储不可用：本次运行仍然生效 */
        }
    }, [navMode]);

    const toggle = useCallback(() => {
        setOpen((value) => !value);
    }, []);
    const cycleMode = useCallback(() => {
        setNavMode((mode) => nextNavMode(mode));
    }, []);
    const nav = useMemo<NavState>(
        () => ({ open, toggle, mode: navMode, cycleMode }),
        [open, toggle, navMode, cycleMode],
    );

    // 收起后的样子是**窗口**的偏好（跨页共享）；hook 在 window 里，壳只把它往下传
    const [chrome, setChrome] = useChrome(localStorage);

    // 全局作业面板：标题栏那颗「作业 N」打开的。不挂在任何页里 —— 它要能在**没有房间**时也打开
    // （应用刚删完房间、或没人接的作业还在跑，正是需要看它的时候）
    const [jobsOpen, setJobsOpen] = useState(false);

    // 全局层向标题栏**注册**的按钮：导航开关 + 活动区（Bot / 后台任务）+ 设置。
    // 清单本身住在 `global.tsx`（有洞就填在那里，别在壳里各写一份）—— 测试钉住
    // `GLOBAL_ACTIVITY_IDS`，所以「重写 App.tsx 时顺手丢了一颗」会直接红。
    const global = useMemo<WindowContribution[]>(
        () =>
            globalContributions({
                nav: { open, onToggle: toggle },
                settings: { on: isSettings },
                backToChatId: backTo?.id,
                ...(backTo === undefined ? {} : { backToAddress: entityAddressOf(backTo) }),
                status: { on: isStatus },
                usage: { on: isUsage || isCost },
                onOpenJobs: () => {
                    setJobsOpen(true);
                },
                // #272：金额入口 → 花费分析 **page**（不再是弹窗）：
                // 在房间页就开当前会话档；不在房间页（设置 / 用量…）落全部会话；已在花费页则回到刚才那间房
                onOpenCost: () => {
                    if (isCost) {
                        if (backTo !== undefined) navigate(entityAddressOf(backTo));
                        return;
                    }
                    navigate(
                        costAddressOf(
                            chat === undefined ? { scope: 'all', chatId: '' } : { scope: 'chat', chatId: chat.id },
                        ),
                    );
                },
            }),
        [open, toggle, isSettings, isStatus, isUsage, isCost, backTo, chat],
    );

    /** 去设置（横幅上的「去配置」）—— 同一件导航，不是另一条路 */
    const openSettings = useCallback(() => {
        navigate(SETTINGS_ADDRESS);
    }, []);

    // 设置页：**没有房间也能进**（这正是「没配置 → 去配置」那条路）
    if (isSettings) {
        return (
            <DialogsProvider value={dialogs}>
                <ShellFrame>
                    <ModelConfigBanner />
                    <PageShell
                        key={settingsPage.type}
                        page={settingsPage}
                        nav={nav}
                        global={global}
                        chrome={chrome}
                        onChromeChange={setChrome}
                    />
                </ShellFrame>
                {dialogs.element}
            </DialogsProvider>
        );
    }

    // 「所有房间」页：与设置页同一套骨架（单区域页），区别只是内容是一张表。
    // 它**可以**在没有房间时进（那时恰好最需要看「还有谁在等我」），所以放在 !chat 之前。
    if (isStatus) {
        return (
            <DialogsProvider value={dialogs}>
                <ShellFrame>
                    <ModelConfigBanner onConfigure={openSettings} />
                    <PageShell
                        key={statusPage.type}
                        page={statusPage}
                        nav={nav}
                        global={global}
                        chrome={chrome}
                        onChromeChange={setChrome}
                    />
                </ShellFrame>
                {dialogs.element}
                {jobsOpen && <JobsPanel onClose={() => setJobsOpen(false)} />}
            </DialogsProvider>
        );
    }

    // 「用量花费」页（##49）：与设置/所有房间同一套骨架，可以在没有房间时进
    if (isUsage) {
        return (
            <DialogsProvider value={dialogs}>
                <ShellFrame>
                    <ModelConfigBanner onConfigure={openSettings} />
                    <PageShell
                        key={usagePage.type}
                        page={usagePage}
                        nav={nav}
                        global={global}
                        chrome={chrome}
                        onChromeChange={setChrome}
                    />
                </ShellFrame>
                {dialogs.element}
                {jobsOpen && <JobsPanel onClose={() => setJobsOpen(false)} />}
            </DialogsProvider>
        );
    }

    // 「花费分析」页（#272）：与设置 / 所有房间 / 用量花费同一套骨架，没有房间也能进
    if (isCost) {
        return (
            <DialogsProvider value={dialogs}>
                <ShellFrame>
                    <ModelConfigBanner onConfigure={openSettings} />
                    <PageShell
                        key={costPage.type}
                        page={costPage}
                        nav={nav}
                        global={global}
                        chrome={chrome}
                        onChromeChange={setChrome}
                    />
                </ShellFrame>
                {dialogs.element}
                {jobsOpen && <JobsPanel onClose={() => setJobsOpen(false)} />}
            </DialogsProvider>
        );
    }

    // 没有房间时**也要**有导航：新建第一个房间的入口就在左栏，把它藏起来等于没法开工
    if (!chat) {
        return (
            <DialogsProvider value={dialogs}>
                <ShellFrame>
                    <ModelConfigBanner onConfigure={openSettings} />
                    <Window contributions={global} chrome={chrome} onChromeChange={setChrome} />
                    {/* 没房间时也要有这条（与 `Workbench` 的 notice 同一位置：标题栏下、导航上） */}
                    <RecoveryNotice />
                    <div className="wb-body">
                        <NavRail nav={nav} />
                        <div className="wb-splash">
                            {loaded ? '还没有房间 —— 用左边的「新建」开一个' : '正在连接 diy …'}
                        </div>
                    </div>
                    <ChaosDock view="other" localChaos={domChaos} hideLauncher openSignal={chaosOpenSignal} />
                </ShellFrame>
                {dialogs.element}
                {jobsOpen && <JobsPanel onClose={() => setJobsOpen(false)} />}
            </DialogsProvider>
        );
    }

    const page = chat === undefined ? settingsPage : pageFor(chat.type);

    return (
        <DialogsProvider value={dialogs}>
            <ShellFrame>
                <ModelConfigBanner onConfigure={openSettings} />
                <PageShell
                    key={page.type}
                    page={page}
                    nav={nav}
                    global={global}
                    chrome={chrome}
                    onChromeChange={setChrome}
                />
            </ShellFrame>
            {dialogs.element}
            {jobsOpen && <JobsPanel onClose={() => setJobsOpen(false)} />}
        </DialogsProvider>
    );
}

/**
 * 页面助手可调用的 app 级能力（批 21 / CapabilityRegistry 的第一批真实能力）。
 * 数组在模块级：usePageBridge 按引用建注册表，每渲染新数组会让长轮询重起。
 */
const APP_PAGE_CAPABILITIES: readonly PageCapabilityDefinition[] = [
    defineTool({
        name: 'diy.where-am-i',
        description: '读当前页面地址（path + 文档标题）——只读，用来回答「我现在在哪个页面」',
        annotations: { readOnlyHint: true },
        execute: () => ({
            url: window.location.href,
            path: `${window.location.pathname}${window.location.search}`,
            title: document.title,
        }),
    }),
    defineTool({
        name: 'diy.open-settings',
        description:
            '在工作台里打开设置页的某一节（不刷新页面）：model 模型 / compact 压缩 / loop 模式 / maintenance 维护任务（模拟测试在全局助手 ⋯ 菜单里）',
        inputSchema: {
            type: 'object',
            properties: {
                section: { type: 'string', enum: Object.keys(SETTINGS_SECTIONS) },
            },
            required: ['section'],
        },
        execute: (input) => {
            const section = (input as { section?: unknown } | undefined)?.section;
            const key = typeof section === 'string' ? section : '';
            if (!Object.prototype.hasOwnProperty.call(SETTINGS_SECTIONS, key)) {
                throw new Error(
                    `没有这个设置分节：${String(section)}（可用：${Object.keys(SETTINGS_SECTIONS).join(' / ')}）`,
                );
            }
            const entry = SETTINGS_SECTIONS[key as keyof typeof SETTINGS_SECTIONS];
            navigate(entry.address);
            return { opened: `/settings/${entry.id}` };
        },
    }),
];

/** 工作台 = 主题壳 + 标题栏 + 全局导航 + 一页区域树 */
export function WorkbenchApp() {
    // 主题应用在最外层：任何页都拿到同一套明暗与配色
    useThemeBootstrap();
    // 侧栏蜂窝绿格点击（diy:open-worker）的全页面入口：所有页都能点，不只项目页左栏
    useGlobalOpenWorker();
    // 页面助手 page.eval 开关（批 6）：标题栏菜单项 / 头像辅助图标 / 页面桥自报能力读同一个值
    const evalEnabled = useAssistantEval();
    // 页面能力确认（批 21 / u49）：页面内非阻塞弹窗（不用 window.confirm：阻塞 JS 会把页面锁死）
    const [capConfirm, setCapConfirm] = useState<PageConfirmRequest | null>(null);
    const capConfirmResolveRef = useRef<((confirmed: boolean) => void) | null>(null);
    const requestCapabilityConfirm = useCallback((request: PageConfirmRequest): Promise<boolean> => {
        // 同一时刻只挂一个确认：旧请求按取消结掉
        capConfirmResolveRef.current?.(false);
        return new Promise<boolean>((resolve) => {
            capConfirmResolveRef.current = resolve;
            setCapConfirm(request);
        });
    }, []);
    const settleCapabilityConfirm = useCallback((confirmed: boolean) => {
        const resolve = capConfirmResolveRef.current;
        capConfirmResolveRef.current = null;
        setCapConfirm(null);
        resolve?.(confirmed);
    }, []);
    useEffect(
        () => () => {
            // 卸载时还挂着的确认：按取消结掉，不让页面桥悬着
            capConfirmResolveRef.current?.(false);
            capConfirmResolveRef.current = null;
        },
        [],
    );
    // 全局页面桥（批 12 / u22）：任意页面都能被页面助手 read_page / guide_page / act_page 读到
    // （dev mock 模式没有服务端桥，关掉轮询）
    const mock = import.meta.env.DEV && new URLSearchParams(window.location.search).has('mock');
    usePageBridge({
        endpoint: '/api/page',
        capabilities: APP_PAGE_CAPABILITIES,
        requestConfirm: requestCapabilityConfirm,
        semanticSnapshot: readSemanticSnapshot,
        // 页面 eval（opt-in 开关在全局助手标题栏 / 头像辅助图标）：关了就不报 eval 能力，服务端快速拒绝
        evalEnabled,
        ...(mock ? { enabled: false } : {}),
    });
    // 2026-11-26：外层那两层 Astryx 的 Theme / LayerProvider 随 Astryx 面一起删了。
    // 主题现在是 shadcn 的 `.dark` 变量（styles.css 的 `:root.dark` 段）+ workbench 自己的
    // `--wb-*`；两者都是 CSS 变量，不需要 React 侧的 provider。
    // 外层 flex 行：页面助手在 dock 形态（挤占侧栏位置）时是真实布局子项，主区自动让宽；
    // float / drawer 是 fixed，不占这一行的地方。
    return (
        <div className="flex h-screen min-h-0">
            <div className="min-w-0 flex-1">
                <Host />
            </div>
            <PageAssistant />
            <SwipeTuningPanel />
            <SourceDialogHost />
            <AlertNotifier />
            {capConfirm !== null && (
                <Modal title="确认页面能力" onClose={() => settleCapabilityConfirm(false)}>
                    <div className="space-y-3 text-sm">
                        <p>{capConfirm.prompt}</p>
                        {capConfirm.input === undefined ? undefined : (
                            <pre className="max-h-72 overflow-auto whitespace-pre-wrap rounded-lg border bg-muted/40 px-2 py-1.5 font-mono text-xs">
                                {capConfirm.name === 'page.eval' &&
                                typeof (capConfirm.input as { code?: unknown }).code === 'string'
                                    ? (capConfirm.input as { code: string }).code
                                    : JSON.stringify(capConfirm.input, null, 2)}
                            </pre>
                        )}
                    </div>
                    <div className="mt-4 flex justify-end gap-2">
                        <Button variant="outline" size="lg" onClick={() => settleCapabilityConfirm(false)}>
                            取消
                        </Button>
                        <Button variant="default" size="lg" onClick={() => settleCapabilityConfirm(true)}>
                            确认执行
                        </Button>
                    </div>
                </Modal>
            )}
        </div>
    );
}
