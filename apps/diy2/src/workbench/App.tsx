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
// 导航自己的收起按钮已停用（`showToggle={false}`）：标题栏左端那颗做的是同一件事。

import {
    JobsPanel,
    RoomDialogsProvider,
    Sidebar,
    navigate,
    roomTitle,
    entityAddressOf,
    useAddress,
    useLoaded,
    useModelSetup,
    useRoomDialogs,
    useRoomDialogsContext,
    useRooms,
    useSelectedRoom,
} from '@diy-agent/entity-chat';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import '../index.css';
import '@diy-agent/workbench-shell/theme.css';

import {
    setActivePreference,
    ShellFrame,
    useChrome,
    usePageWorkbench,
    Window,
    Workbench,
    type PageDef,
    type WindowContribution,
} from '@diy-agent/workbench-shell';

import { globalContributions } from './global';
import {
    materializeView,
    pageFor,
    settingsPage,
    specPage,
    statusPage,
    usagePage,
    wbViews,
    workflowPage,
} from './pages';
import { SETTINGS_ADDRESS, SETTINGS_PAGE } from './settings';
import { RecoverySheet } from './RecoverySheet';
import { STATUS_PAGE } from './status';
import { USAGE_PAGE } from './usage';
import { WORKFLOW_PAGE } from './workflow';
import { SPEC_PAGE } from './spec';
import { useThemeBootstrap } from './ThemePicker';

// ── 全局层：导航 ───────────────────────────────────────────────────────────────

/** 导航的开关（全局层持有）—— 标题栏上的那颗按钮由这里当贡献注册，window 不认识它 */
interface NavState {
    open: boolean;
    toggle: () => void;
}

const NAV_OPEN_KEY = 'workbench:nav-open';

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
 * 收起态是 56px 图标列。它**不参与**页层的骨架 —— 见文件头。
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
                {setup.configured
                    ? '设置 → 模型 里拉一次目录快照'
                    : '设置 → 模型 里填 provider 与 key（写到那份文件）'}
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
    const dialogs = useRoomDialogsContext();

    return (
        <Sidebar
            open={nav.open}
            onToggle={nav.toggle}
            // 收起 / 展开按钮长在**导航自己的标题栏右端**（2026-12-03 用户：从主标题栏挪过来）——
            // 收回它原来的位置：动作属于导航，离操作对象近一点。侧栏收起后这颗居中显示，
            // 仍然是展开的唯一入口。
            showToggle
            onCreateProject={dialogs.openProject}
            onCreateTask={dialogs.openTask}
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
 * 为什么在 app 里而不是壳里：任务页 3 块、项目页 2 块，而「切页时按钮不跳」是 diy2 的
 * 产品决定（2026-11-30 用户裁），不是布局层的通则。壳只提供覆盖口，值由 app 给。
 */
// 导出给测试：它和页模板的区域 id 必须对得上 —— 对不上时按钮会说
// 「「资产」不属于这一页」，点了没反应（2026-12-05 真机踩到过）。
export const AREA_SLOTS = [
    { id: 'detail', title: '详情' },
    { id: 'assets', title: '资产' },
    { id: 'diag', title: '诊断' },
] as const;

/**
 * 标题栏中间的文字：普通房间就是房间名；**工作流页换成面包屑**（2026-12-03 用户：
 * 「在总标题栏加面包屑形式导航」）。
 *
 * 为什么是「任务 › 工作流 › run 名」而不是别的：一条 run 属于某个任务（`ownerId`），
 * 人从任务页起它，回头该能按原路回去 —— 一条能点回去的路径，比一串只读的 id 有用。
 *
 * 工作流 run 有**自己独立的页面**（`/workflow/<runId>`），不进任务页；面包屑的「工作流」
 * 那一级落回任务页左栏的「工作流」列表（2026-12-06 列表搬到左栏）。
 * 归属从 room.data 的 `ownerId` 反查 —— 那个列才是唯一口径（`taskId` 早删了）。
 */
function PageTitle({ fallback }: { fallback: string | null }): React.ReactNode {
    const address = useAddress();
    const rooms = useRooms();
    if (address.page !== WORKFLOW_PAGE) return fallback;
    // 工作流页的地址里只有 runId：父容器从 room.data 反查（workflow room 记着 ownerId）。
    //
    // 2026-12-06 修：这里原来读 `data.taskId`，而那个列早被迁移 055 删了、投影出来恒为
    // 字符串 `"undefined"` —— 于是面包屑永远只显示「任务 › 工作流 › run 名」而点不回去。
    // 归属的唯一口径是 `ownerId`（任务和项目都能起 run，两种都认）。
    const wfRoom = rooms.find(
        (item) => item.type === 'workflow' && String((item.data as { runId?: string }).runId) === address.id,
    );
    const ownerId = String((wfRoom?.data as { ownerId?: string } | undefined)?.ownerId ?? '');
    const owner = rooms.find((item) => item.id === ownerId);
    const ownerType = typeof wfRoom?.data['ownerType'] === 'string' ? wfRoom.data['ownerType'] : 'task';
    // room 标题是「<那句话> · <spec 名>」：面包屑最后一级只要前半（spec 名在下一行 / 卡片上有）
    const runTitle = wfRoom === undefined ? address.id : roomTitle(wfRoom).replace(/ · [^·]+$/u, '');
    /**
     * 回宿主容器页。`selectWorkflows = true` 是「工作流」那一级：目标页要停在左栏的
     * 工作流列表，而不是默认的「目标」tab。
     *
     * 为什么写目标页的 localStorage 偏好而不是 `api.setActive`：`api` 属于**当前**
     * （工作流）页，`setActive` 只会写 `workbench:workflow`，对马上挂载的任务页无效
     * —— 那行代码以前是死的（2026-12-07 复核发现，面包屑点了落在「目标」）。
     */
    const backToOwner = (selectWorkflows: boolean): void => {
        if (owner === undefined) return;
        if (selectWorkflows && typeof window !== 'undefined') {
            setActivePreference(pageFor(owner.type).type, 'detail', 'task-workflows', window.localStorage);
        }
        navigate(entityAddressOf(owner));
    };
    return (
        <nav className="flex min-w-0 items-center gap-1 text-xs">
            <button type="button" onClick={() => backToOwner(false)} className="shrink-0 text-muted-foreground hover:text-foreground hover:underline">
                {owner === undefined ? (ownerType === 'project' ? '项目' : '任务') : roomTitle(owner)}
            </button>
            <span className="shrink-0 text-muted-foreground/60">›</span>
            <button type="button" onClick={() => backToOwner(true)} className="shrink-0 text-muted-foreground hover:text-foreground hover:underline">
                工作流
            </button>
            <span className="shrink-0 text-muted-foreground/60">›</span>
            <span className="min-w-0 truncate font-medium" title={runTitle}>
                {runTitle}
            </span>
        </nav>
    );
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
    const api = usePageWorkbench(page, wbViews, materializeView);
    // 标题栏中间那颗字是**业务**（当前房间名）：壳不认识它，由这里算好递进去
    const room = useSelectedRoom();
    /*
     * 清掉**上一版留下的** `flow-chat` 运行时 tab（2026-12-07 用户把工作流改回独立页）。
     *
     * 布局偏好是持久化的（`workbench:<pageType>.opened`）：用户上一版在任务页开过工作流对话，
     * 这版 `materializeView` 已经不认识那个 kind —— 不清的话，刷新后会在中间回来一个
     * 标题还在、内容写「这个视图没有实现」的空壳 tab。只清一次，之后由用户正常开关。
     */
    const cleanedFlowTabs = useRef(false);
    useEffect(() => {
        if (cleanedFlowTabs.current) return;
        cleanedFlowTabs.current = true;
        for (const def of [page.center, ...page.sides]) {
            for (const view of api.viewsOf(def.id)) {
                if (view.id.startsWith('flow-chat:')) api.closeView(view.id);
            }
        }
    }, [api, page]);
    return (
        <Workbench
            api={api}
            views={wbViews}
            navRail={<NavRail nav={nav} />}
            global={global}
            chrome={chrome}
            onChromeChange={onChromeChange}
            title={<PageTitle fallback={room === undefined ? null : roomTitle(room)} />}
            areaSlots={AREA_SLOTS}
        />
    );
}

function Host() {
    const address = useAddress();
    const room = useSelectedRoom();
    const rooms = useRooms();
    const loaded = useLoaded();
    const dialogs = useRoomDialogs();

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
    /** 「工作流」页（2026-12-02）：独立路由 `/workflow/:id`，盒流形态 */
    const isWorkflow = address.page === WORKFLOW_PAGE;
    /** 「工作流定义」页（2026-12-06 u155）：独立路由 `/spec[/<id>]`，看/改 spec */
    const isSpec = address.page === SPEC_PAGE;

    /** 在设置页时 `useSelectedRoom()` 是空的 —— 齿轮要「返回对话」就得知道回到哪一间 */
    // 必须是 state 而不是 ref：`backTo` 要参与渲染（菜单项的目标房间），在 render 期读 `ref.current`
    // 正是 React Compiler 报的 `Cannot access refs during render` —— 而且 ref 变了不触发重渲染，
    // 「进设置页 → 齿轮返回」会拿到上一次渲染时的旧房间。state 的这次额外渲染只在切房间时发生。
    const [lastRoomId, setLastRoomId] = useState<string>('');
    const roomId = room?.id;
    useEffect(() => {
        if (roomId !== undefined) setLastRoomId(roomId);
    }, [roomId]);
    const backTo = rooms.find((item) => item.id === lastRoomId) ?? rooms[0];

    // 导航的开关提到了壳这一层：标题栏左端要放它的按钮，而标题栏是整宽的一条
    const [open, setOpen] = useState(loadNavOpen);

    useEffect(() => {
        try {
            localStorage.setItem(NAV_OPEN_KEY, open ? '1' : '0');
        } catch {
            /* 存储不可用：本次运行仍然生效，只是下次回到展开 */
        }
    }, [open]);

    const toggle = useCallback(() => {
        setOpen((value) => !value);
    }, []);
    const nav = useMemo<NavState>(() => ({ open, toggle }), [open, toggle]);

    // 收起后的样子是**窗口**的偏好（跨页共享）；hook 在 window 里，壳只把它往下传
    const [chrome, setChrome] = useChrome();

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
                backToRoomId: backTo?.id,
                ...(backTo === undefined ? {} : { backToAddress: entityAddressOf(backTo) }),
                status: { on: isStatus },
                usage: { on: isUsage },
                onOpenJobs: () => {
                    setJobsOpen(true);
                },
            }),
        [open, toggle, isSettings, isStatus, isUsage, backTo],
    );

    /** 去设置（横幅上的「去配置」）—— 同一件导航，不是另一条路 */
    const openSettings = useCallback(() => {
        navigate(SETTINGS_ADDRESS);
    }, []);

    // 设置页：**没有房间也能进**（这正是「没配置 → 去配置」那条路）
    if (isSettings) {
        return (
            <RoomDialogsProvider value={dialogs}>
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
            </RoomDialogsProvider>
        );
    }

    // 「所有房间」页：与设置页同一套骨架（单区域页），区别只是内容是一张表。
    // 它**可以**在没有房间时进（那时恰好最需要看「还有谁在等我」），所以放在 !room 之前。
    if (isStatus) {
        return (
            <RoomDialogsProvider value={dialogs}>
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
            </RoomDialogsProvider>
        );
    }

    // 「用量花费」页（##49）：与设置/所有房间同一套骨架，可以在没有房间时进
    if (isUsage) {
        return (
            <RoomDialogsProvider value={dialogs}>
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
            </RoomDialogsProvider>
        );
    }

    // 「工作流定义」页（2026-12-06 u155）：单区域页，不需要房间上下文 —— 地址里的 id 是 specId
    if (isSpec) {
        return (
            <RoomDialogsProvider value={dialogs}>
                <ShellFrame>
                    <ModelConfigBanner onConfigure={openSettings} />
                    <PageShell
                        key={specPage.type}
                        page={specPage}
                        nav={nav}
                        global={global}
                        chrome={chrome}
                        onChromeChange={setChrome}
                    />
                </ShellFrame>
                {dialogs.element}
                {jobsOpen && <JobsPanel onClose={() => setJobsOpen(false)} />}
            </RoomDialogsProvider>
        );
    }

    // 「工作流」页（2026-12-02）：单区域页，不需要房间上下文 —— 地址里的 id 就是 runId
    if (isWorkflow) {
        return (
            <RoomDialogsProvider value={dialogs}>
                <ShellFrame>
                    <ModelConfigBanner onConfigure={openSettings} />
                    <PageShell
                        key={workflowPage.type}
                        page={workflowPage}
                        nav={nav}
                        global={global}
                        chrome={chrome}
                        onChromeChange={setChrome}
                    />
                </ShellFrame>
                {dialogs.element}
                {jobsOpen && <JobsPanel onClose={() => setJobsOpen(false)} />}
            </RoomDialogsProvider>
        );
    }

    // 没有房间时**也要**有导航：新建第一个房间的入口就在左栏，把它藏起来等于没法开工
    if (!room) {
        return (
            <RoomDialogsProvider value={dialogs}>
                <ShellFrame>
                    <ModelConfigBanner onConfigure={openSettings} />
                    <Window contributions={global} chrome={chrome} onChromeChange={setChrome} />
                    <div className="wb-body">
                        <NavRail nav={nav} />
                        <div className="wb-splash">
                            {loaded ? '还没有房间 —— 用左边的「新建」开一个' : '正在连接 diy2 …'}
                        </div>
                    </div>
                </ShellFrame>
                {dialogs.element}
                {jobsOpen && <JobsPanel onClose={() => setJobsOpen(false)} />}
            </RoomDialogsProvider>
        );
    }

    const page = pageFor(room.type);

    return (
        <RoomDialogsProvider value={dialogs}>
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
        </RoomDialogsProvider>
    );
}

/** 工作台 = 主题壳 + 标题栏 + 全局导航 + 一页区域树 */
export function WorkbenchApp() {
    // 主题应用在最外层：任何页（含没有标题栏的 /workflow/:id）都拿到同一套明暗与配色
    useThemeBootstrap();
    // 2026-11-26：外层那两层 Astryx 的 Theme / LayerProvider 随 Astryx 面一起删了。
    // 主题现在是 shadcn 的 `.dark` 变量（styles.css 的 `:root.dark` 段）+ workbench 自己的
    // `--wb-*`；两者都是 CSS 变量，不需要 React 侧的 provider。
    return (
        <>
            <Host />
            {/*
             * 启动恢复清单（2026-12-08）：挂最外层，**不阻塞**工作台 ——
             * 它自己拉一次 `recovery.list`，没有可恢复的东西就什么都不渲染。
             * 放在这里而不是某个页里：用户可能启动后直接去设置 / 用量页，
             * 而「上次没跑完」跟他在哪一页无关。
             */}
            <RecoverySheet />
        </>
    );
}
