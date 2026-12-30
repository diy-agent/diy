// Sidebar.tsx —— 侧栏的**壳**：宽度、收起、拖拽、头尾，以及「把 `NAV_SOURCES` 铺出来」。
//
// 置顶 / 项目 / 历史 / 未归属 四块在 `src/nav/` 里，各自是一个 `NavSource`；壳只负责
// 按数组顺序铺开 `render(context)`（2026-12-21：公开注册插槽已删，只剩这个普通常量数组）。

import { LayoutGrid, Pin, PinOff, Plus, Settings } from 'lucide-react';
import * as React from 'react';

import type { Chat } from '../model';
import type { NavContext, NavHost } from '../nav';
import { NAV_SOURCES } from '../nav/index';
import { useAddress } from '../store';
import { HONEY_DENSITY_LABEL, nextHoneyDensity, toggleHoneyDensity, useHoneyDensity } from '../nav/honeyDensity';
import { Button } from '@diy-agent/ui-shadcn';
import { EdgeHandle } from './EdgeHandle';

// ── 侧栏宽度（用户：项目导航和聊天之间要能拖）───────────────────────────────
//
// 收起态（rail 28px）没有“可调的宽度”这回事 —— 那是一个图标列的固定尺寸，
// 手柄只在展开态渲染，否则拖了也看不见变化。
const SIDEBAR_W_KEY = 'entity-chat:sidebar-width';
const SIDEBAR_W_DEFAULT = 256;
const SIDEBAR_W_MIN = 200;
const SIDEBAR_W_MAX = 520;
/** 收起态宽度（rail）—— 一个图标 + 极窄内边距，不参与拖拽（批 26：56 → 28，减半） */
const SIDEBAR_RAIL_W = 28;

/** 导航态（pin 按钮切换）：固定态（缺省，当前式）/ 悬浮态 */
export type NavMode = 'pinned' | 'hover-float';

const NAV_MODE_LABEL: Record<NavMode, string> = {
    pinned: '固定',
    'hover-float': '悬浮',
};

/** 点击 pin 按钮的下一态：固定 ↔ 悬浮 */
export function nextNavMode(mode: NavMode): NavMode {
    return mode === 'pinned' ? 'hover-float' : 'pinned';
}

function clampWidth(px: number): number {
    if (!Number.isFinite(px)) return SIDEBAR_W_DEFAULT;
    return Math.min(SIDEBAR_W_MAX, Math.max(SIDEBAR_W_MIN, Math.round(px)));
}

/** 存过的宽度（脏数据/超范围一律夹回合法区间 —— 一个坏值不该让侧栏把聊天挤没） */
function loadWidth(): number {
    try {
        const raw = Number(localStorage.getItem(SIDEBAR_W_KEY));
        return raw > 0 ? clampWidth(raw) : SIDEBAR_W_DEFAULT;
    } catch {
        return SIDEBAR_W_DEFAULT;
    }
}

export function Sidebar({
    open,
    onToggle,
    onCreateProject,
    onCreateWork,
    onRequestDelete,
    onOpenSettings,
    widthMode = 'own',
    navMode = 'pinned',
    onCycleNavMode,
}: {
    open: boolean;
    onToggle: () => void;
    onCreateProject: () => void;
    onCreateWork: (projectId: string) => void;
    onRequestDelete: (chat: Chat) => void;
    /**
     * 底部的模型设置入口。**可选** —— 不传 = 不渲染。
     *
     * 工作台就是这种情形：设置已经放在窗口标题栏右端（全局、跨页都在），
     * 侧栏底部再来一颗（左下角）做的是同一个动作，两个入口隔着半屏反而让人犹豫点哪个。
     */
    onOpenSettings?: () => void;
    /**
     * 宽度归谁管。
     *
     * `own`（缺省）= 侧栏自己带宽度与右缘拖拽手柄，存 `localStorage`——整页 App 的形态。
     *
     * `fill` = 宽度交给外层容器（工作台的 dock area）：不写宽度、不渲染手柄。
     * 两边都管就是两个真源：宿主的 area 拖到 320，下一次挂载又被 localStorage 的 240
     * 盖回去，而且那根手柄与 area 的分屏线只差几像素、谁都拖不准。
     */
    widthMode?: 'own' | 'fill';
    /**
     * 导航态（diy 工作台）：
     *   · pinned（缺省）—— 当前式：手动收起/展开，展开占位；
     *   · hover-float —— 悬浮态：折叠成 rail，hover 时展开的整块浮在页面上不占布局（不挤右侧），离开缩回。
     */
    navMode?: NavMode;
    /** 传了才画 pin 按钮（点一下循环切到下一态） */
    onCycleNavMode?: () => void;
}) {
    // 壳只关心「当前地址」（来源们拿它判高亮）。chats / 错误 / 会话这些不归它管：
    // 整份快照会让每次 emit（包含别的房间来了一条消息）都把整张侧栏重铺一遍。
    const address = useAddress();
    const honeyDensity = useHoneyDensity();

    const [width, setWidth] = React.useState(loadWidth);
    /** 拖拽中：宽度跟着指针实时变，这时必须**摘掉 width 过渡**，否则宽度在鼠标后面追 */
    const [resizing, setResizing] = React.useState(false);
    const asideRef = React.useRef<HTMLElement | null>(null);
    /** 宽度与右缘手柄归不归自己管（见 `widthMode`） */
    const own = widthMode === 'own';
    // 悬浮态：展开归 hover，收起归鼠标离开（与 pin 的 open 无关）
    const hoverable = own && navMode === 'hover-float';
    const float = hoverable;
    const [hovered, setHovered] = React.useState(false);
    const expanded = hoverable ? hovered : open;
    /** 拖拽结束时落盘（拖的途中每帧都写 localStorage 是白费） */
    const persistWidth = React.useCallback((px: number) => {
        try {
            localStorage.setItem(SIDEBAR_W_KEY, String(px));
        } catch {
            /* 存储不可用：本次运行仍然生效，只是重启回到默认 */
        }
    }, []);

    const onGripDown = React.useCallback(
        (event: React.PointerEvent<HTMLDivElement>) => {
            if (!expanded) return;
            event.preventDefault();
            const left = asideRef.current?.getBoundingClientRect().left ?? 0;
            // 指针捕获：拖到聊天区上、拖出窗口也不会丢 move 事件（拖选框不跟着断）
            event.currentTarget.setPointerCapture(event.pointerId);
            setResizing(true);
            let latest = width;
            const onMove = (ev: PointerEvent) => {
                latest = clampWidth(ev.clientX - left);
                setWidth(latest);
                // 拖拽时把 select 禁掉，否则指针经过行文字会顺手选一大片
                document.body.style.userSelect = 'none';
            };
            const onUp = () => {
                window.removeEventListener('pointermove', onMove);
                window.removeEventListener('pointerup', onUp);
                window.removeEventListener('pointercancel', onUp);
                document.body.style.userSelect = '';
                setResizing(false);
                persistWidth(latest);
            };
            window.addEventListener('pointermove', onMove);
            window.addEventListener('pointerup', onUp);
            window.addEventListener('pointercancel', onUp);
        },
        [expanded, width, persistWidth],
    );

    // 来源只拿到壳的动作，不拿到整个 Sidebar 的 props（否则来源迟早会开始依赖
    // 「侧栏能干什么」，而壳就再也改不动了）
    const host = React.useMemo<NavHost>(
        () => ({ onCreateProject, onCreateWork, onRequestDelete, onExpandSidebar: onToggle }),
        [onCreateProject, onCreateWork, onRequestDelete, onToggle],
    );
    const navContext = React.useMemo<NavContext>(() => ({ open: expanded, address, host }), [expanded, address, host]);

    const nextMode = nextNavMode(navMode);
    const pinTitle = `导航态：${NAV_MODE_LABEL[navMode]}（点击切到${NAV_MODE_LABEL[nextMode]}态）`;
    const PinIcon = navMode === 'pinned' ? Pin : PinOff;
    const sideWidth = expanded ? width : SIDEBAR_RAIL_W;
    // ui-token-ok: 悬浮态展开面板的宽度过渡（与侧栏本体的 transition-[width] 同一套）
    const floatPanelClass = `absolute inset-y-0 left-0 z-30 flex flex-col overflow-hidden border-r border-sidebar-border bg-sidebar text-sidebar-foreground ${expanded ? 'shadow-xl' : ''} ${resizing ? '' : 'transition-[width] duration-200'}`;

    return (
        <aside
            ref={asideRef}
            onPointerEnter={() => {
                if (hoverable) setHovered(true);
            }}
            onPointerLeave={() => {
                if (hoverable) setHovered(false);
            }}
            // `relative` 是给右缘手柄的定位锚（absolute inset-y-0 right-0）：
            // 手柄盖在 border 上，视觉上就是「这条线能拖」。
            className={
                float
                    ? 'group relative h-full shrink-0'
                    : `group relative flex flex-col overflow-hidden border-r border-sidebar-border bg-sidebar text-sidebar-foreground ${own ? 'shrink-0' : 'min-w-0'} ${resizing ? '' : 'transition-[width] duration-200'}`
            }
            style={float ? { width: SIDEBAR_RAIL_W } : own ? { width: sideWidth } : undefined}
            data-sidebar-width={own ? sideWidth : undefined}
            data-sidebar-nav-mode={navMode}
        >
            {/* 悬浮态：aside 只占 rail 宽度（不挤右侧），展开的整块靠这层 absolute 浮在页面上 */}
            <div
                className={float ? floatPanelClass : 'relative flex h-full min-h-0 min-w-0 flex-1 flex-col'}
                style={float ? { width: sideWidth } : undefined}
            >
                {/* 头：**只留动作**（用户 2026-11-24：「diy」「容器对话」两个字符串删掉，新建入口放到外面）。
                    品牌名和副标题每轮都在、却从不提供任何信息；房间名在下面的树里已经高亮了。
                    新建项目从「项目」小标题那行搬到这 —— 它是侧栏级动作，不该长在某个分组里。 */}
                {(expanded || onCycleNavMode !== undefined) && (
                    <div className={`flex items-center border-b border-sidebar-border py-2 ${expanded ? 'gap-2 px-3' : 'flex-col justify-center gap-0.5 px-0.5'}`}>
                        {expanded && (
                            <Button
                                variant="ghost"
                                size="icon-xs"
                                onClick={onCreateProject}
                                title="从本机目录新建项目"
                                className="text-muted-foreground"
                            >
                                <Plus className="size-4" />
                            </Button>
                        )}
                        {expanded && (
                            <Button
                                variant="ghost"
                                size="icon-xs"
                                onClick={toggleHoneyDensity}
                                title={`蜂窝密度：${HONEY_DENSITY_LABEL[honeyDensity]}（点击切到${HONEY_DENSITY_LABEL[nextHoneyDensity(honeyDensity)]}）`}
                                aria-label="切换侧栏蜂窝密度"
                                data-honey-density-toggle={honeyDensity}
                                className="text-muted-foreground"
                            >
                                <LayoutGrid className="size-4" />
                            </Button>
                        )}
                        <div className={`flex items-center gap-1 ${expanded ? 'ml-auto' : 'flex-col'}`}>
                            {onCycleNavMode !== undefined && (
                                <Button
                                    variant="ghost"
                                    size="icon-xs"
                                    onClick={onCycleNavMode}
                                    title={pinTitle}
                                    aria-label={pinTitle}
                                    className="text-muted-foreground"
                                >
                                    <PinIcon className="size-4" />
                                </Button>
                            )}
                            {/* u72：上边栏的收缩/展开按钮已删（与边缘小把手 EdgeHandle 冲突，
                                收起/展开归把手与 ⌘B） */}
                        </div>
                    </div>
                )}

                <div className={`min-h-0 flex-1 overflow-y-auto py-2 ${expanded ? 'px-2' : 'px-1'}`}>
                    {NAV_SOURCES.map((source) => (
                        <React.Fragment key={source.id}>{source.render(navContext)}</React.Fragment>
                    ))}
                </div>

                {/* 底部那一行：展开时有说明文字，收起时只剩设置这颗。两者都没有就整行不渲染 ——
                    否则收起态会留下一条只有 border 的空条。 */}
                {(expanded || onOpenSettings !== undefined) && (
                    <div className={`flex items-center border-t border-sidebar-border py-2 ${expanded ? 'justify-end px-3' : 'justify-center'}`}>
                        {onOpenSettings !== undefined && (
                            <Button
                                variant="ghost"
                                size="icon-xs"
                                onClick={onOpenSettings}
                                title="模型设置"
                                className="text-muted-foreground"
                            >
                                <Settings className="size-4" />
                            </Button>
                        )}
                    </div>
                )}

                {/* 右缘拖拽手柄（就这样写，不抽组件）：让它在视觉上**盖住那条 border** ——
                    「这条线能拖」比在旁边加一个可拖的小块更直接。双击复位到默认宽。
                    收起态不渲染：那是一个图标列的固定尺寸，拖了也看不见变化。 */}
                {expanded && own && (
                    <div
                        role="separator"
                        aria-orientation="vertical"
                        aria-label="拖动调整侧栏宽度（双击复位）"
                        title="拖动调整侧栏宽度（双击复位）"
                        data-sidebar-grip
                        onPointerDown={onGripDown}
                        onDoubleClick={() => {
                            setWidth(SIDEBAR_W_DEFAULT);
                            persistWidth(SIDEBAR_W_DEFAULT);
                        }}
                        className="absolute inset-y-0 right-0 z-10 w-1.5 cursor-col-resize touch-none hover:bg-foreground/10 active:bg-foreground/20"
                    />
                )}
            </div>
            {/* 边缘把手（批 26 u67）：点击展开/缩回，沿边缘上下拖拉，悬停/靠近不透明 */}
            <EdgeHandle
                side="left"
                storageKey="sidebar"
                data-agent-id="sidebar.handle"
                // u80：悬浮展开态（hover-float）下 aside 只占 rail 宽，展开面板是 absolute 浮出来的；
                // 把手要跟着面板右缘跑，不能停在 rail 边上（否则看起来钉死在固定位置）
                style={float ? { right: SIDEBAR_RAIL_W - sideWidth } : undefined}
                expanded={expanded}
                onToggle={() => {
                    if (hoverable) setHovered((value) => !value);
                    else onToggle();
                }}
            />
        </aside>
    );
}
