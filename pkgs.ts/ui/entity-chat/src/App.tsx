import * as React from 'react';

import { SURFACES } from './surfaces/registry';
import { ChatMenu, SurfaceTabs } from './components/ConversationBar';
import { ComposerBar } from './components/ComposerBar';
import { Sidebar } from './components/Sidebar';
import { type Chat } from './model';
import { actions, useError, useLoaded, useMarkChatRead, useSelectedChat } from './store';
import { useSurfaceId } from './surface';
import { useChatDialogs } from './useChatDialogs';
import type { ConversationView } from './view';
import { Diy2AgentSurface, Diy2TraceView } from './agent-surface';

/**
 * 对话区的**唯一一行头**（用户 2026-11-24）：左侧表面切换，右侧能力入口。
 *
 * 删掉的两样（用户原话「项目、diy 这两个字符串删掉，三点操作按钮上移」）：
 * · 类型标签（`☑ 项目`）—— 侧栏那行已经在用图标/位置说同一件事；
 * · 大标题（`diy`）—— 侧栏高亮的行就是它，而顶部窗口标题栏也写着。
 *
 * 于是原来两行（头 + tabs）变成**一行**：表面切换上移到这里，kebab 也跟着上移。
 * 少掉的那一行不是为了好看 —— 它站的位置是视线第一落点，常驻内容却没有任何可操作的东西。
 *
 * `bar="host"`：宿主（工作台的区域标题栏）已经画了表面切换和房间菜单，这一行整条不画。
 *
 * `memo` 的意义：`App` 因「侧栏一行的高亮变了」这类原因重渲时，它不该跟着整块重画。
 */
const ConversationBar = React.memo(function ConversationBar({
    chat,
    onAddMember,
    onOpenSettings,
}: {
    chat: Chat;
    onAddMember?: (() => void) | undefined;
    onOpenSettings: () => void;
}) {
    return (
        <div className="flex items-center gap-1 border-b px-4 py-1.5">
            <SurfaceTabs />
            <span className="ml-auto flex shrink-0 items-center gap-1">
                <ChatMenu chat={chat} onAddMember={onAddMember} onOpenSettings={onOpenSettings} />
            </span>
        </div>
    );
});

/**
 * 宿主可裁掉哪些「外壳」。默认全开 = 原来的整页形态。
 *
 * `sidebar: false` —— 宿主管导航（工作台把「有哪些房间」画在自己的左栏里，
 *   再让这一层画一遍就是两条侧栏，还各带一套宽度拖拽）；裁掉的是**壳**，
 *   不是能力：房间切换、新建、设置这些仍然由宿主通过 store 的钩子做。
 *
 * 2026-12-16 u23：任务面板（任务详情 / 相关任务）整套删掉了 —— 任务就是一个 chat 房间，
 * 不再有自绘的详情面板。
 */
export function App({
    sidebar = true,
    bar = 'self',
    onManageRoles,
    onOpenModelSettings,
    onOpenCompactSettings,
    view,
    surface = 'default',
}: {
    sidebar?: boolean;
    /**
     * 聊天面用哪一套（批 18 / u56 阶段 1f）：
     *   · `default` = 现有 `Surface`（ShadcnSurface 自家渲染；格式完整，默认走它）；
     *   · `shared`  = 共享组件（AgentChatWorkspace + Diy2AgentSurface，同时 demo 在用；仍在补 parity）。
     * 只在「对话」视图生效（trace / next 仍走原面）。开关由宿主给（`?surface=shared`，2026-12-19 纠偏后回退为 opt-in）。
     */
    surface?: 'default' | 'shared';
    /**
     * 会话区看哪一面（`chat` / `trace`）。
     *
     * **由宿主给**，不是自己存：工作台把这当作两个**区域视图**（`pages.tsx` 的
     * `defineView({ area: 'conversation' })`），切 tab = 导航 —— 后退 / 刷新 / 贴链接
     * 都免费得到。第一版做成了自己的模块 store + 手写 tab，于是标题栏出现了两组
     * 「对话」（用户 2026-12-09 当场指出）。
     */
    view?: ConversationView;
    /** 底栏机器人配置面板里的「去配置页」：宿主给一个带房间类型深链的动作 */
    onManageRoles?: () => void;
    /** 会话模型面板里「缺省模型」链接：打开宿主的缺省模型配置页 */
    onOpenModelSettings?: () => void;
    /** 上下文面板里「压缩配置」入口：打开宿主的「设置 → 压缩」页 */
    onOpenCompactSettings?: () => void;
    /**
     * 对话区顶部那条（表面切换 + 房间菜单）谁来画。
     *
     * `self`（缺省）= 这条组件自己画一行（整页形态）。
     * `host` = 宿主已经画了（工作台把它摆进区域标题栏，跟「对话」那个名字同一行），
     *   这里就**不再占一行** —— 宿主接管的好处正是「少掉一行常驻空白」。
     */
    bar?: 'self' | 'host';
} = {}) {
    // 四个窄订阅。这层以前是 `useStore()`（整份快照），于是**每一条** `emit` ——
    // 别的房间来了消息、某个房间多了个待答提问、侧栏换了个高亮 —— 都会把整个 App
    // 连同侧栏、三个 nav 块一起重渲一遍。
    //
    // `useSelectedChat` 的快照是 `chats` 数组里的那个元素：rename / 改状态时会换新对象
    // （`refresh` 整份换新），所以「侧栏已改名、头部不动」那个老毛病不会因为去掉整份
    // 快照而回来。
    const loaded = useLoaded();
    const error = useError();
    const chat = useSelectedChat();
    /**
     * 未读水位：「这个房间开着且页面可见」就报到最后一条（含新到达的）—— 判据在 hook 里。
     * 没挂到别的组件上是因为它是**页面级**的事实（哪一页被看），与具体表面无关。
     */
    useMarkChatRead(chat?.id);
    // 弹窗（新建项目 / 建任务 / 加成员 / 设置 / 删房间 / 换模型）整体在 useChatDialogs 里：
    // 工作台要用同一套，状态不能长在这一层。
    const dialogs = useChatDialogs();
    // 选哪一面：状态在 `surface.ts` 的模块 store（宿主也要画那几颗 tab，见那里的注释）
    const [surfaceId] = useSurfaceId();

    React.useEffect(() => {
        actions.bootstrap();
    }, []);

    const [sidebarOpen, setSidebarOpen] = React.useState<boolean>(() => {
        try {
            return localStorage.getItem('entity-chat:sidebar') !== 'closed';
        } catch {
            return true;
        }
    });
    // 传给侧栏的回调必须 stable：`Sidebar` 把它们放进 `useMemo` 的 host，再传给每一行；
    // 每次渲染新建一个函数，行上的 `React.memo` 就永远拦不住（props 比不等）。
    // useChatDialogs 返回的动作本身已经是 useCallback，直接透传即可。
    const { openProject, openTask, requestDelete, openSettings } = dialogs;
    const onCreateProject = openProject;
    const onCreateTask = openTask;
    const onRequestDelete = requestDelete;
    const onOpenSettings = openSettings;

    /**
     * 输入框底栏那一行。**必须 memo**：它是 `SurfaceHost` 的 prop，而 `SurfaceHost` 是
     * `React.memo` 的（切 tab 只有 `visible` 该变）—— 每次 App 重渲都新建一个元素，
     * 那个 memo 就白写了，隐藏着的表面会跟着整块重画。
     */
    const composerExtras = React.useMemo(
        () =>
            chat === undefined ? undefined : (
                <ComposerBar
                    chat={chat}
                    onManageRoles={onManageRoles}
                    {...(onOpenModelSettings === undefined ? {} : { onOpenModelSettings })}
                    {...(onOpenCompactSettings === undefined ? {} : { onOpenCompactSettings })}
                />
            ),
        [chat, onManageRoles, onOpenModelSettings, onOpenCompactSettings],
    );

    const toggleSidebar = React.useCallback(() => {
        setSidebarOpen((open) => {
            try {
                localStorage.setItem('entity-chat:sidebar', open ? 'closed' : 'open');
            } catch {
                /* 忽略 */
            }
            return !open;
        });
    }, []);

    React.useEffect(() => {
        // 侧栏不归这一层管时，⌘B 也不该由它接管：宿主自己的收起快捷键会在 window 上撞车
        if (!sidebar) return;
        const onKey = (event: KeyboardEvent) => {
            if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'b') {
                event.preventDefault();
                toggleSidebar();
            }
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [sidebar, toggleSidebar]);

    return (
        <div className="flex h-full">
            {sidebar && (
                <Sidebar
                    open={sidebarOpen}
                    onToggle={toggleSidebar}
                    onCreateProject={onCreateProject}
                    onCreateTask={onCreateTask}
                    onRequestDelete={onRequestDelete}
                    onOpenSettings={onOpenSettings}
                />
            )}

            <main className="relative flex min-w-0 flex-1">
                <div className="flex min-w-0 flex-1 flex-col">
                    {!loaded ? (
                        <div className="flex flex-1 flex-col items-center justify-center gap-2 text-sm text-muted-foreground">
                            <span className="flex items-center gap-2">
                                <span className="size-3 animate-spin rounded-full border-2 border-current border-t-transparent" />
                                连接 diy2 后端…
                            </span>
                            {error !== undefined && (
                                <span className="text-[11px] text-destructive">上次失败：{error}（正在重试）</span>
                            )}
                        </div>
                    ) : chat === undefined ? (
                        <div className="flex flex-1 items-center justify-center text-sm text-muted-foreground">
                            左侧选择一个容器
                        </div>
                    ) : (
                        <>
                            {bar === 'self' && (
                            <ConversationBar chat={chat} onOpenSettings={onOpenSettings} />
                            )}
                            {/*
                             * 房间状态条（谁在等你 / 谁没动）**只在 surface 里那一处**渲染（贴输入框上沿）。
                             * 这里原来也挂了一份，于是同一个 ask 提示在页面上下各出现一次
                             * （2026-12-06 用户：「ask 提示占满了上下两处重复了」）。留下面那份的理由：
                             * 它离输入框最近，跳过去答完就能继续打字。
                             */}
                            {surface === 'shared' && (view ?? 'chat') === 'chat' ? (
                                <div className="flex min-h-0 flex-1 flex-col">
                                    <Diy2AgentSurface
                                        chatId={chat.id}
                                        {...(bar === 'self'
                                            ? {
                                                  views: [
                                                      { id: 'chat', label: '对话' },
                                                      {
                                                          id: 'trace',
                                                          label: '执行',
                                                          content: <Diy2TraceView chatId={chat.id} />,
                                                      },
                                                  ],
                                              }
                                            : {})}
                                        {...(composerExtras === undefined ? {} : { composerExtras })}
                                        {...(onOpenModelSettings === undefined ? {} : { onOpenModelSettings })}
                                    />
                                </div>
                            ) : (
                                <SurfaceViews
                                    surfaceId={surfaceId}
                                    targetId={chat.id}
                                    composerExtras={composerExtras}
                                    {...(view === undefined ? {} : { view })}
                                    {...(onOpenModelSettings === undefined ? {} : { onOpenModelSettings })}
                                />
                            )}
                        </>
                    )}
                    {loaded && error !== undefined && (
                        <div className="border-t border-destructive/40 bg-destructive/10 px-3 py-1 text-[11px]">
                            后端：{error}
                        </div>
                    )}
                </div>
            </main>

            {dialogs.element}

        </div>
    );
}

/**
 * 三个表面**都挂载**，只把非当前项隐藏。
 * 之前每次切 tab 都卸载再挂载，长会话要重新渲染几百条 markdown —— 这就是切换卡顿的来源。
 * 用 `display: contents` 让当前项不额外包一层盒子，布局和其他 flex 子项一致。
 */
/** 已挂载的表面用 memo 包住：切 tab 只改显示，不让隐藏的表面跟着重渲染 */
const SurfaceHost = React.memo(function SurfaceHost({
    visible,
    Component,
    targetId,
    composerExtras,
    view,
    onOpenModelSettings,
}: {
    visible: boolean;
    Component: React.FC<{
        targetId: string;
        composerExtras?: React.ReactNode;
        view?: ConversationView;
        onOpenModelSettings?: () => void;
    }>;
    targetId: string;
    composerExtras?: React.ReactNode;
    view?: ConversationView;
    onOpenModelSettings?: () => void;
}) {
    return (
        <div className={visible ? 'contents' : 'hidden'}>
            <Component
                targetId={targetId}
                composerExtras={composerExtras}
                {...(view === undefined ? {} : { view })}
                {...(onOpenModelSettings === undefined ? {} : { onOpenModelSettings })}
            />
        </div>
    );
});

function SurfaceViews({
    surfaceId,
    targetId,
    composerExtras,
    view,
    onOpenModelSettings,
}: {
    surfaceId: string;
    targetId: string;
    composerExtras?: React.ReactNode;
    view?: ConversationView;
    onOpenModelSettings?: () => void;
}) {
    const [visited, setVisited] = React.useState<ReadonlySet<string>>(() => new Set([surfaceId]));
    React.useEffect(() => {
        setVisited((current) => (current.has(surfaceId) ? current : new Set([...current, surfaceId])));
    }, [surfaceId]);

    return (
        <>
            {SURFACES.filter((surface) => visited.has(surface.id)).map((surface) => (
                <SurfaceHost
                    key={`${surface.id}:${targetId}`}
                    visible={surface.id === surfaceId}
                    Component={surface.Component}
                    targetId={targetId}
                    composerExtras={composerExtras}
                    {...(view === undefined ? {} : { view })}
                    {...(onOpenModelSettings === undefined ? {} : { onOpenModelSettings })}
                />
            ))}
        </>
    );
}
