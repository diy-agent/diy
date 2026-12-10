// RecoveryNotice.tsx —— 标题栏下方的「上次还有没跑完的」提示卡（2026-12-08）。
//
// 用户原话（这一版的来由）：
//   「把启动时的提示 dialog 改为标题栏提示卡，横在标题栏下方，可以展开那种，
//    不阻碍我们导航到对应的 room 进行观测是否真的要启动……展开后可以点击列表中的
//    会话导航到对应对话，查看后可以勾选启动或不启动。」
//
// 所以它**不是**模态框，而是壳内的一条通知栏：
//
//   · 收起态 —— 一行：「上次有 N 项没跑完」+ 看看是哪些 + 恢复已选 + 跳过。
//     不拦点击、不遮导航，用户可以照常点左边的房间进去看。
//   · 展开态 —— 逐项列出（房间 / 工作流）。**点名字 = 过去看**，行首复选框 = 决定恢复它。
//     两件事分开：点一下分不清「选上了」还是「只是看了一眼」的话，这个界面就没用了。
//
// 为什么不做成 dialog：dialog 会挡住导航，而这里最要紧的动作恰恰是「先进那个房间看看它
// 到底在等什么」。挡住了就只能盲选 —— 这正是用户要改掉它的原因。
//
// 数据全在服务端（`diy2.recovery.list`，只读、不构造 actor）；没有可恢复项时整条不渲染。

import { Badge, Button, Checkbox } from '@diy-agent/ui-shadcn';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { diy2, navigate, roomAddressOf } from '@diy-agent/entity-chat';
import { useCallback, useEffect, useState } from 'react';

import { workflowAddressOf } from './workflow';

/** 一条「还有活在排队」的房间（服务端 `diy2.recovery.list`） */
interface RecoverableRoom {
    id: string;
    title: string;
    messages: number;
    /** 这个房间多久没动静了（毫秒）。服务端只在「确实静了很久」时才给 —— 见 recovery.list */
    idleMs?: number;
}

/** 一条还 `running` 的工作流 */
interface RecoverableRun {
    id: string;
    title: string;
    roomId: string | null;
    currentStage: string | null;
    updatedAt: number;
}

interface RecoveryList {
    rooms: RecoverableRoom[];
    runs: RecoverableRun[];
}

type Phase = 'loading' | 'idle' | 'running' | 'done';

/**
 * 这份状态放**模块级**，不放组件里（2026-12-08 实测踩到）。
 *
 * 为什么：这条提示卡要「点进去看那个房间，看完回来接着勾」。而页面切换会让组件**重新挂载**
 * —— `PageShell` 带 `key={page.type}`，跨页必然重建。状态放组件里的话，用户每看一个房间回来，
 * 展开态与勾选就全没了，等于每次都要重新挑一遍。
 *
 * 为什么不塞 context / 全局 store：它只服务这一个组件，生命周期就是「本进程」——
 * 放进 entity-chat 的 store 会让一个纯 UI 的临时状态污染业务状态树。
 */
/**
 * 「跳过」要跨**刷新**保留（2026-12-08 用户报的）。
 *
 * 现场：点过跳过，但每开一个新页面（= 新标签页 / 刷新）它又回来 —— 因为那份状态只是模块内存，
 * 页面一刷新就没了。这对用户等于「跳过按钮没用」。
 *
 * 为什么用 `sessionStorage` 而不是 `localStorage`：
 *   · 它是**这个标签页**的会话状态。「跳过」表达的是「本次我先不处理」，
 *     不是全局偏好 —— 放到 localStorage 会让「我以后都不想看到它」变成永久关掉，
 *     而下次启动真出问题时这条提示就再也不响了（那才是真危险）。
 *   · 新开标签页 = 新的会话，重新问一次是合理的（用户确实新开了一屏）。
 *
 * 存的是**跳过时的清单指纹**而不是一个布尔值：清单变了（又出现新的待恢复项）就该重新提示，
 * 否则「跳过」会把**新问题**一起吞掉。
 */
const DISMISS_KEY = 'diy2:recovery:dismissed';

/** 清单指纹：按 id 排序拼串。内容没变 = 还是同一批，不该再打扰 */
function fingerprintOf(list: RecoveryList): string {
    const rooms = list.rooms.map((room) => room.id).sort();
    const runs = list.runs.map((run) => run.id).sort();
    return JSON.stringify([rooms, runs]);
}

function readDismissed(): string | null {
    try {
        return sessionStorage.getItem(DISMISS_KEY);
    } catch {
        // 存储不可用（隐身模式 / 被禁）：退化成「本次页面内有效」，不因此报错
        return null;
    }
}

/** 「静了多久」说成人话：分钟 / 小时 / 天三档，够判断「是刚才卡住还是隔夜了」 */
function idleTextOf(ms: number): string {
    const minutes = Math.floor(ms / 60_000);
    if (minutes < 60) return `静了 ${String(minutes)} 分钟`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `静了 ${String(hours)} 小时`;
    return `静了 ${String(Math.floor(hours / 24))} 天`;
}

function writeDismissed(value: string | null): void {
    try {
        if (value === null) sessionStorage.removeItem(DISMISS_KEY);
        else sessionStorage.setItem(DISMISS_KEY, value);
    } catch {
        // 同上：存不下就不存，本次页面内仍然按内存里的 `view.dismissed` 生效
    }
}

const view: {
    /** 展开态：跨导航保留（否则「看完回来接着勾」不成立） */
    expanded: boolean;
    /** 清单是「启动那一刻的快照」：拉过一次就复用，重新挂载不重拉 */
    cached: RecoveryList | null;
    /** 用户跳过 / 恢复完：本进程内不再显示（跳过还写 `sessionStorage`，跨刷新记住，见 `DISMISS_KEY`） */
    dismissed: boolean;
    /** 勾选：`null` = 还没初始化（缺省全选，最常见的选择是「接着上次继续」） */
    checkedRooms: Set<string> | null;
    checkedRuns: Set<string> | null;
} = { expanded: false, cached: null, dismissed: false, checkedRooms: null, checkedRuns: null };

export function RecoveryNotice() {
    /*
     * 本地 state 只做两件事：拿回清单（首次）、触发重渲染。
     * **真值在 `view`** —— 组件重挂载时从这里读回来。
     */
    const [phase, setPhase] = useState<Phase>(view.cached === null ? 'loading' : 'idle');
    const [data, setData] = useState<RecoveryList>(view.cached ?? { rooms: [], runs: [] });
    const [, bump] = useState(0);
    const redraw = useCallback(() => {
        bump((value) => value + 1);
    }, []);

    useEffect(() => {
        // 快照已在：直接复用（重新挂载不该重拉，内容本来也不会变）
        if (view.cached !== null) return;
        let cancelled = false;
        void (async () => {
            try {
                const list = await diy2.recovery.list();
                if (cancelled) return;
                /*
                 * 服务端**每个实例只给一次**（`recoveryServed`，见 apps/diy2/server/app.ts）。
                 * 所以重复请求（StrictMode 双跑 / 重新挂载）拿回来的可能是空清单 ——
                 * 那不能覆盖已经拿到的那份，否则提示会“闪一下就没了”。
                 */
                view.cached ??= list;
                // 缺省全选
                view.checkedRooms ??= new Set(view.cached.rooms.map((room) => room.id));
                view.checkedRuns ??= new Set(view.cached.runs.map((run) => run.id));
                /*
                 * 上次（本标签页）跳过的是**同一批** ⇒ 继续不显示。
                 * 清单变了（又冒出新的待恢复项）就让指纹对不上 —— 那时重新提示，
                 * 否则「跳过」会把新问题一起吞掉（见 `DISMISS_KEY` 的注释）。
                 */
                if (readDismissed() === fingerprintOf(list)) view.dismissed = true;
                setData(view.cached);
            } catch {
                // 拉不到就当没有可恢复的（这条不该为它挡住工作台）
            } finally {
                if (!cancelled) setPhase('idle');
            }
        })();
        return () => {
            cancelled = true;
        };
    }, []);

    /*
     * ⚠️ 所有 hook 必须在早退**之前**。
     * 第一版把 `return null` 写在 `useCallback` 上面，React 抛 error #310
     * （hooks 顺序随数据变）—— 实测白屏过一次。
     */
    const submit = useCallback(async () => {
        setPhase('running');
        try {
            await diy2.recovery.run({
                rooms: [...(view.checkedRooms ?? [])],
                runs: [...(view.checkedRuns ?? [])],
            });
        } catch {
            // 单条失败服务端已逐条兜住并记日志；不让它把这条卡在「恢复中」
        } finally {
            view.dismissed = true;
            // 恢复完这批就清掉跳过记录：下次真有新东西时才该提示
            writeDismissed(null);
            setPhase('done');
            redraw();
        }
    }, [redraw]);

    const toggle = (checked: Set<string>, id: string): Set<string> => {
        const next = new Set(checked);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return next;
    };

    const checkedRooms = view.checkedRooms ?? new Set<string>();
    const checkedRuns = view.checkedRuns ?? new Set<string>();
    const total = data.rooms.length + data.runs.length;
    if (view.dismissed || phase === 'loading' || (phase === 'idle' && total === 0)) return null;

    const selected = checkedRooms.size + checkedRuns.size;

    return (
        <div className="wb-banner wb-banner-notice" role="status">
            {/* 收起态也要能一眼看出「有几项」—— 那是决定要不要展开的唯一依据 */}
            <span className="wb-banner-title">上次还有 {String(total)} 项没跑完</span>
            {/* 展开 / 收起用仓里那一套折叠按钮（ghost + 箭头 + aria-expanded），
                不再是一个裸的文字按钮（用户 2026-12-09：「改为统一的可折叠按钮」）。 */}
            <Button
                variant="ghost"
                size="xs"
                onClick={() => {
                    view.expanded = !view.expanded;
                    redraw();
                }}
                aria-expanded={view.expanded}
                title={view.expanded ? '收起清单' : '展开看看上次哪些东西没跑完'}
                className="gap-1 px-1.5 text-xs font-normal text-muted-foreground aria-expanded:bg-transparent aria-expanded:text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground"
            >
                {view.expanded ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
                {view.expanded ? '收起' : '看看是哪些'}
            </Button>
            <button
                className="wb-banner-action"
                disabled={phase === 'running' || selected === 0}
                onClick={() => void submit()}
            >
                {phase === 'running' ? '恢复中…' : `恢复已选的 ${String(selected)} 项`}
            </button>
            <button
                className="wb-banner-hint wb-banner-action"
                onClick={() => {
                    view.dismissed = true;
                    // 记住「跳过的就是这一批」：本标签页刷新后不再弹，但新问题还会弹
                    writeDismissed(fingerprintOf(data));
                    redraw();
                }}
            >
                跳过
            </button>

            {view.expanded ? (
                <div className="wb-banner-notice-body">
                    {data.rooms.length === 0 ? null : (
                        <section className="flex flex-col gap-1">
                            <h3 className="text-xs font-medium text-muted-foreground">还有消息没处理</h3>
                            {data.rooms.map((room) => (
                                <div key={room.id} className="flex items-center gap-2 text-sm">
                                    {/* 复选框 = 决定恢复它；点名字 = 过去看 —— 两件事分开 */}
                                    <Checkbox
                                        aria-label={`恢复 ${room.title}`}
                                        checked={checkedRooms.has(room.id)}
                                        onCheckedChange={() => {
                                            view.checkedRooms = toggle(checkedRooms, room.id);
                                            redraw();
                                        }}
                                    />
                                    <button
                                        className="truncate text-left underline-offset-2 hover:underline"
                                        onClick={() => {
                                            navigate(roomAddressOf({ id: room.id }));
                                        }}
                                        title="点开看看它到底在等什么（不会启动）"
                                    >
                                        {room.title}
                                    </button>
                                    <Badge variant="secondary">{room.messages} 条</Badge>
                                    {/*
                                     * 「多久没动静」：服务端只把**确实静了很久**的算进清单，
                                     * 所以这里的时长就是「它卡了多久」。写成人话，不用毫秒数。
                                     */}
                                    {room.idleMs === undefined ? null : (
                                        <span className="text-xs text-muted-foreground">
                                            {idleTextOf(room.idleMs)}
                                        </span>
                                    )}
                                </div>
                            ))}
                        </section>
                    )}

                    {data.runs.length === 0 ? null : (
                        <section className="flex flex-col gap-1">
                            <h3 className="text-xs font-medium text-muted-foreground">还在跑的工作流</h3>
                            {data.runs.map((run) => (
                                <div key={run.id} className="flex items-center gap-2 text-sm">
                                    <Checkbox
                                        aria-label={`恢复 ${run.title}`}
                                        checked={checkedRuns.has(run.id)}
                                        onCheckedChange={() => {
                                            view.checkedRuns = toggle(checkedRuns, run.id);
                                            redraw();
                                        }}
                                    />
                                    <button
                                        className="truncate text-left underline-offset-2 hover:underline"
                                        onClick={() => {
                                            navigate(workflowAddressOf(run.id));
                                        }}
                                        title="点开看看它停在哪个阶段（不会启动）"
                                    >
                                        {run.title}
                                    </button>
                                    {run.currentStage === null ? null : (
                                        <Badge variant="outline">{run.currentStage}</Badge>
                                    )}
                                </div>
                            ))}
                        </section>
                    )}
                </div>
            ) : null}
        </div>
    );
}
