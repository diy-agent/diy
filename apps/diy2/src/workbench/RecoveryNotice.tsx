// RecoveryNotice.tsx —— 标题栏下方的「上次还有没跑完的」提示卡（2026-12-08）。
//
// 用户原话（这一版的来由）：
//   「把启动时的提示 dialog 改为标题栏提示卡，横在标题栏下方，可以展开那种，
//    不阻碍我们导航到对应的 chat 进行观测是否真的要启动……展开后可以点击列表中的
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
import { diy2, navigate, chatAddressOf } from '@diy-agent/entity-chat';
import { useEffect, useSyncExternalStore } from 'react';

import { PAGE_ASSISTANT_CHAT_ID, requestOpenAssistant } from './assistantPin';

/** 一条「还有活在排队」的房间（服务端 `diy2.recovery.list`） */
interface RecoverableChat {
    id: string;
    title: string;
    messages: number;
    /** 这个房间多久没动静了（毫秒）。服务端只在「确实静了很久」时才给 —— 见 recovery.list */
    idleMs?: number;
}

interface RecoveryList {
    /** 清单对应的启动时刻（服务端 `recovery.list` 给）：指纹的一部分 —— 同一次启动同一份清单只提示一次 */
    bootAt?: number;
    chats: RecoverableChat[];
}

type Phase = 'loading' | 'idle' | 'running' | 'done';

/**
 * 「跳过 / 已恢复」要跨**刷新、新标签页**保留（2026-12-08 / 2026-12-23 用户报的）。
 *
 * 现场：点过跳过，但每开一个新页面（= 新标签页 / 刷新）它又回来 —— 因为那份状态只是模块内存，
 * 页面一刷新就没了。这对用户等于「跳过按钮没用」。
 *
 * 2026-12-23 起服务端清单可重复读（结果缓存），所以「只提示一次」都由这份指纹管，
 * 用 `localStorage`（跨标签页 / 重开浏览器有效）：
 *   · 以前担心「localStorage 会把以后都不想看到它永久关掉」——现在不会：指纹带 `bootAt`，
 *     下次启动的清单是另一个 `bootAt`，指纹对不上 → 重新提示。
 *   · 存的是**清单指纹**而不是一个布尔值：同一份清单处理过（跳过 / 已恢复）才不弹。
 */
const DISMISS_KEY = 'diy2:recovery:dismissed';

/**
 * 清单指纹：`bootAt` + 房间 id（排序）。
 *
 * 为什么带 `bootAt`（2026-12-23）：服务端清单现在**可重复读**（结果缓存，刷新/重连/另一标签页
 * 拿到的都是同一份）；「只提示一次」由这里的指纹管 —— 同一份清单处理过（跳过 / 已恢复）就
 * 写指纹不再弹，下次重启换了 `bootAt` 的新清单（哪怕房间 ids 一样）才会重新提示。
 */
function fingerprintOf(list: RecoveryList): string {
    return JSON.stringify({ bootAt: list.bootAt ?? null, chats: list.chats.map((chat) => chat.id).sort() });
}

function readDismissed(): string | null {
    try {
        return localStorage.getItem(DISMISS_KEY);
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
        if (value === null) localStorage.removeItem(DISMISS_KEY);
        else localStorage.setItem(DISMISS_KEY, value);
    } catch {
        // 同上：存不下就不存，本次页面内仍然按内存里的 `view.dismissed` 生效
    }
}

/**
 * 同一条清单请求的并发去重。
 *
 * 为什么需要：React StrictMode 会把 effect 跑两遍（第一遍的 cleanup 后紧接第二遍），两个请求同时
 * 发出；共用同一个 Promise，只有一个请求，两边都拿到同一份结果（少一次重查）。
 */
let listing: Promise<RecoveryList> | null = null;

function fetchRecoveryList(): Promise<RecoveryList> {
    if (listing !== null) return listing;
    const run = diy2.recovery.list();
    listing = run;
    void run.then(
        () => {
            if (listing === run) listing = null;
        },
        () => {
            if (listing === run) listing = null;
        },
    );
    return run;
}

interface NoticeState {
    /** 展开态：跨导航保留（否则「看完回来接着勾」不成立） */
    expanded: boolean;
    /** 清单是「启动那一刻的快照」：拉过一次就复用，重新挂载不重拉 */
    cached: RecoveryList | null;
    /** 用户跳过 / 恢复完：本进程内不再显示（跳过还写 `sessionStorage`，跨刷新记住，见 `DISMISS_KEY`） */
    dismissed: boolean;
    /** 勾选：`null` = 还没初始化（缺省全选，最常见的选择是「接着上次继续」） */
    checkedChats: Set<string> | null;
    phase: Phase;
}

/**
 * 这份状态放**模块级**，不放组件里（2026-12-08 实测踩到）。
 *
 * 为什么：这条提示卡要「点进去看那个房间，看完回来接着勾」。而页面切换会让组件**重新挂载**
 * —— `PageShell` 带 `key={page.type}`，跨页必然重建。状态放组件里的话，用户每看一个房间回来，
 * 展开态与勾选就全没了，等于每次都要重新挑一遍。
 *
 * 为什么不塞 context / 全局 store：它只服务这一个组件，生命周期就是「本进程」——
 * 放进 entity-chat 的 store 会让一个纯 UI 的临时状态污染业务状态树。
 *
 * ⚠️ 必须是**不可变快照 + useSyncExternalStore**（2026-12-21 用户报：展开 / 取消 / 跳过全点不动，
 * 只有「恢复已选」能发请求）。旧写法是直接改模块对象字段再 `bump` 一个未读取的 state：
 * React Compiler 把整块 JSX 按它看见的局部依赖（data、phase）缓存，模块对象字段不在依赖里
 * ⇒ `bump` 后依赖没变、复用旧 JSX，点击等于没反应。现在每次 `emit` 都换引用并通知订阅者。
 */
const EMPTY_LIST: RecoveryList = { chats: [] };
const EMPTY_CHECKED = new Set<string>();
let view: NoticeState = {
    expanded: false,
    cached: null,
    dismissed: false,
    checkedChats: null,
    phase: 'loading',
};
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}

function snapshot(): NoticeState {
    return view;
}

function emit(patch: Partial<NoticeState>): void {
    view = { ...view, ...patch };
    for (const listener of listeners) listener();
}

function applyList(list: RecoveryList): void {
    const previous = view.checkedChats;
    const prevCached = view.cached;
    /*
     * 同一份清单重拉（重连抖动 / 重新挂载）才保留用户的勾选；**新一次启动**（bootAt 变了）
     * 是一份新清单，全部重新缺省勾上。
     * 旧写法无条件按 `previous.has(id)` 过滤：重启后页面不刷新时，上一份清单的勾选集里没有
     * 新房间 ⇒ 新清单里所有房间都被过滤成未勾选（「上次还有 1 项没跑完 / 恢复已选的 0 项」）。
     */
    const sameBoot = prevCached !== null && prevCached.bootAt !== undefined && prevCached.bootAt === list.bootAt;
    // 同一份清单里新冒出来的房间不在旧清单里：没有可保留的选择 ⇒ 缺省勾上
    const prevIds = new Set(prevCached?.chats.map((chat) => chat.id) ?? []);
    emit({
        cached: list,
        checkedChats: new Set(
            list.chats
                .map((chat) => chat.id)
                .filter((id) => previous === null || !sameBoot || !prevIds.has(id) || previous.has(id)),
        ),
        /*
         * 上次（本标签页）跳过的是**同一批** ⇒ 继续不显示。
         * 清单变了（又冒出新的待恢复项）就让指纹对不上 —— 那时重新提示，
         * 否则「跳过」会把新问题一起吞掉（见 `DISMISS_KEY` 的注释）。
         */
        dismissed: readDismissed() === fingerprintOf(list),
    });
}

function toggle(checked: Set<string>, id: string): Set<string> {
    const next = new Set(checked);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
}

export function RecoveryNotice() {
    const state = useSyncExternalStore(subscribe, snapshot, snapshot);
    const data = state.cached ?? EMPTY_LIST;

    useEffect(() => {
        let cancelled = false;
        const pull = async (initial: boolean): Promise<void> => {
            // 快照已在：挂载时直接复用（重新挂载不该重拉）；重连时即便已有缓存也要重拉 ——
            // 后端可能已经重启（新进程的清单带新 `bootAt`），横条要能自己冒出来
            if (initial && view.cached !== null) {
                emit({ phase: 'idle' });
                return;
            }
            try {
                /*
                 * 服务端清单**同实例可重复读**（结果缓存，见 apps/diy2/server/app.ts）。
                 * 并发请求走 `fetchRecoveryList` 去重；「只提示一次」靠 `DISMISS_KEY` 的指纹
                 * （`bootAt` + 房间 ids）—— 同一份清单跳过/恢复过就不再弹，新 `bootAt` 重新提示。
                 */
                const list = await fetchRecoveryList();
                applyList(list);
            } catch {
                // 拉不到就当没有可恢复的（这条不该为它挡住工作台）；连上后的回调会再试
            }
            // 不用 finally：React Compiler 不支持 try/finally（跳过优化）
            if (!cancelled) emit({ phase: 'idle' });
        };
        void pull(true);
        /*
         * 页面没刷新、后端重启了：StreamHub 自己会退避重连（房间流靠首帧 `ready` 补拉），
         * 但这条提示卡原先只在挂载时拉一次，重连后没人叫它再问 → 只能刷新页面才出现。
         * 连接状态一变（首次连上 / 重连）就再拉一次恢复清单。
         */
        const subscribeConnection = (diy2 as { subscribeConnection?: (listener: (connected: boolean) => void) => () => void })
            .subscribeConnection;
        const unsubscribe =
            typeof subscribeConnection === 'function'
                ? subscribeConnection.call(diy2, (connected) => {
                      if (connected) void pull(false);
                  })
                : undefined;
        return () => {
            cancelled = true;
            unsubscribe?.();
        };
    }, []);

    const submit = async (): Promise<void> => {
        const chats = [...(state.checkedChats ?? [])];
        emit({ phase: 'running' });
        try {
            await diy2.recovery.run({ chats });
        } catch {
            // 单条失败服务端已逐条兜住并记日志；不让它把这条卡在「恢复中」
        }
        // 恢复完也记上这一份的指纹：刷新/重连再拉回同一份清单（服务端缓存可重复读）不该又弹；
        // 下次重启换了 `bootAt` 的新清单才重新提示。
        writeDismissed(fingerprintOf(data));
        emit({ dismissed: true, phase: 'done' });
    };

    const checkedChats = state.checkedChats ?? EMPTY_CHECKED;
    const total = data.chats.length;
    if (state.dismissed || state.phase === 'loading' || (state.phase === 'idle' && total === 0)) return null;

    const selected = checkedChats.size;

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
                    emit({ expanded: !state.expanded });
                }}
                aria-expanded={state.expanded}
                title={state.expanded ? '收起清单' : '展开看看上次哪些东西没跑完'}
                className="gap-1 px-1.5 text-xs font-normal text-muted-foreground aria-expanded:bg-transparent aria-expanded:text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground"
            >
                {state.expanded ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
                {state.expanded ? '收起' : '看看是哪些'}
            </Button>
            <button
                className="wb-banner-action"
                disabled={state.phase === 'running' || selected === 0}
                onClick={() => void submit()}
            >
                {state.phase === 'running' ? '恢复中…' : `恢复已选的 ${String(selected)} 项`}
            </button>
            <button
                className="wb-banner-hint wb-banner-action"
                onClick={() => {
                    // 记住「跳过的就是这一批」：本标签页刷新后不再弹，但新问题还会弹
                    writeDismissed(fingerprintOf(data));
                    emit({ dismissed: true });
                }}
            >
                跳过
            </button>

            {state.expanded ? (
                <div className="wb-banner-notice-body">
                    {data.chats.length === 0 ? null : (
                        <section className="flex flex-col gap-1">
                            <h3 className="text-xs font-medium text-muted-foreground">还有消息没处理</h3>
                            {data.chats.map((chat) => (
                                <div key={chat.id} className="flex items-center gap-2 text-sm">
                                    {/* 复选框 = 决定恢复它；点名字 = 过去看 —— 两件事分开 */}
                                    <Checkbox
                                        aria-label={`恢复 ${chat.title}`}
                                        checked={checkedChats.has(chat.id)}
                                        onCheckedChange={() => {
                                            emit({ checkedChats: toggle(checkedChats, chat.id) });
                                        }}
                                    />
                                    <button
                                        className="truncate text-left underline-offset-2 hover:underline"
                                        onClick={() => {
                                            // 内置页面助手不在 chat.list / 侧栏里：导航到普通对话页打不开，改成展开悬浮窗
                                            if (chat.id === PAGE_ASSISTANT_CHAT_ID) {
                                                requestOpenAssistant();
                                                return;
                                            }
                                            navigate(chatAddressOf({ id: chat.id }));
                                        }}
                                        title={
                                            chat.id === PAGE_ASSISTANT_CHAT_ID
                                                ? '展开页面助手看它在等什么（不会启动）'
                                                : '点开看看它到底在等什么（不会启动）'
                                        }
                                    >
                                        {chat.title}
                                    </button>
                                    <Badge variant="secondary">{chat.messages} 条</Badge>
                                    {/*
                                     * 「多久没动静」：服务端只把**确实静了很久**的算进清单，
                                     * 所以这里的时长就是「它卡了多久」。写成人话，不用毫秒数。
                                     */}
                                    {chat.idleMs === undefined ? null : (
                                        <span className="text-xs text-muted-foreground">
                                            {idleTextOf(chat.idleMs)}
                                        </span>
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
