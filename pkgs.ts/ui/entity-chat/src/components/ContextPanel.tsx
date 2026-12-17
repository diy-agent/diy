// ContextPanel —— 每个 bot 的**窗口占用** + 手动压缩入口。
//
// 位置：2026-11-24 起在**输入框底栏**（`ComposerBar`，与模型 / 作业同一行）——
// 用户要的是其他 agent 那种形状：上下文、模型、作业都在输入框大框的最底下一行。
// 因此 chip 的弹层默认**向上**开（`side="up"`）：底栏在屏幕底部，向下开没有位置。
//
// 2026-12-16 面板重做（用户四条）：
//   · 信息区（占用 % / 轮次 / tokens）放**卡片上方**、与操作区隔开；**不显示会话名字**；
//   · 操作区分**三个 tab**（三条互斥的路）：**找回记忆**（折叠 + 自查指令，不调摘要）/
//     **摘要**（折叠 + 检查点摘要）/ **清零**（彻底截断、不去找历史）；
//     轮次滑条与预估只在前两个 tab 有；
//   · 三个 tab 最下面都有一颗一级的、占满宽度的长按钮「运行」。
//   顺序固定：信息区 → 操作区（tab + 内容）→ 底部「运行」。
//
// 2026-12-17 用户口径（修订）：摘要的独立 tab 保留，但**核算时不单独显示摘要消耗**；
// 预估块给两段（单值，不画区间）：**压缩成本预估**与**压缩后成本预估**，再加一张历史
// **每请求花费柱状图**（纵轴金额坐标 / hover 明细 / 末尾两根虚柱 = 压缩成本与压缩后）。
//
// 2026-12-02 起的口径仍有效：默认不取摘要（= 「找回记忆」tab）；
// 保留轮次滑条上限 = 当前实际轮数；窗口按会话实际生效的模型算；
// 对比预估口径与后端 compactEstimate 同源。

import { Settings } from 'lucide-react';
import * as React from 'react';

import {
    moneyText,
    type CompactCostForecast,
    type CompactEstimate,
    type SessionInfo,
} from '@diy-agent/chat-core';
import type { Chat } from '../model';

import {
    Button,
    Popover,
    PopoverContent,
    PopoverTrigger,
    RadialProgress,
    Slider,
    Tabs,
    TabsContent,
    TabsList,
    TabsTrigger,
} from '@diy-agent/ui-shadcn';

import { contextWindowOf } from '../models';
import { actions, useProviders, useStore } from '../store';
import { CostForecastChart, requestCostPoints } from './CostForecastChart';
import type { TurnRequestView } from './TraceLedger';

function fmt(value: number): string {
    // 窗口动辄 1M：一行里「1048.6k」太长，到 M 就换单位
    if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
    return value >= 1000 ? `${(value / 1000).toFixed(1)}k` : String(value);
}

/** 占用比例 → 三档色（DESIGN §1 的状态色：常规 / 接近阈值 / 超限） */
function toneOf(ratio: number): 'primary' | 'amber' | 'destructive' {
    if (ratio >= 0.95) return 'destructive';
    if (ratio >= 0.8) return 'amber';
    return 'primary';
}

/** 预估 tooltip：把算式摊开，数字对得上才信 */
function estimateTitle(estimate: CompactEstimate, summarize: boolean): string {
    const lines = [
        `当前 ${fmt(estimate.tokens)} tok = 折叠区 ${fmt(estimate.foldTokens)} + 保留 ${fmt(estimate.retainedTokens)}`,
        `每请求固定开销 system+tools ≈ ${fmt(estimate.fixedTokens)} tok`,
        summarize
            ? '压缩成本 = 写检查点（全上下文）+ 同轮收尾回复（折叠下轮生效，仍是旧全上下文）两次请求输入合计'
            : '压缩成本 = 折叠（纯计算 $0）+ 自查请求 1 次',
        '压缩后成本 = 压缩后下一请求（固定开销 + 折叠说明/摘要 + 保留区）',
        `显示单值 = 缓存过期（input 全价）档，含峰谷倍率、不含输出 token；命中缓存时：压缩 ${costRangeText(estimate.compress)}、压缩后 ${costRangeText(estimate.after)}`,
        '缓存时长不可预测：TTL 由上游决定，命中与否差异很大',
        '估算口径与真压缩同源，不是 provider 账单',
    ];
    return lines.join('\n');
}

/** 场景预测的金额区间：「$低 ~ $高」；无价目 = 「—」 */
function costRangeText(forecast: CompactCostForecast): string {
    if (forecast.cached === undefined && forecast.uncached === undefined) return '—';
    const lo = forecast.cached ?? forecast.uncached ?? 0;
    const hi = forecast.uncached ?? forecast.cached ?? 0;
    return `${moneyText(lo)} ~ ${moneyText(hi)}`;
}

/** 单值成本文本（缓存过期全价档：预算的保守口径）；无价目 = 「—」 */
function singleCostText(forecast: CompactCostForecast): string {
    if (forecast.uncached === undefined && forecast.cached === undefined) return '—';
    return moneyText(forecast.uncached ?? forecast.cached ?? 0);
}

/** 信息区一行：占用环 + 百分比 + 轮次 / tokens（**不显示名字**，2026-12-16） */
function InfoRow({ session, windowTokens }: { session: SessionInfo; windowTokens: number | undefined }) {
    const used = session.stats.tokens;
    const ratio = windowTokens === undefined || windowTokens === 0 ? undefined : used / windowTokens;
    const pct = ratio === undefined ? undefined : Math.round(ratio * 100);
    return (
        <div className="flex items-center gap-2 text-xs">
            <RadialProgress
                value={pct === undefined ? null : Math.min(100, pct)}
                {...(ratio === undefined ? {} : { tone: toneOf(ratio) })}
                label={`上下文占用 ${pct === undefined ? '未知' : `${pct}%`}`}
            />
            <span className="w-9 shrink-0 text-right tabular-nums text-muted-foreground">
                {pct === undefined ? '—' : `${pct}%`}
            </span>
            <span
                className="min-w-0 flex-1 truncate tabular-nums text-muted-foreground"
                title={windowTokens === undefined ? `${used} tok（窗口未知）` : `${used} / ${windowTokens} tok`}
            >
                {session.stats.turns} 轮 · {fmt(used)}
                {windowTokens === undefined ? '' : ` / ${fmt(windowTokens)}`}
            </span>
        </div>
    );
}

/** 操作区三条互斥的 route：找回记忆（折叠 + 自查）/ 摘要 / 清零 */
type ContextTab = 'recall' | 'summary' | 'reset';

export function ContextPanel({
    chat,
    side = 'up',
    onOpenCompactSettings,
}: {
    chat: Chat;
    side?: 'up' | 'down';
    /** 跳到宿主的「设置 → 压缩」页（保留轮次 / 触发线在那里改；2026-12-16 用户：面板里给入口） */
    onOpenCompactSettings?: () => void;
}) {
    const state = useStore();
    const providers = useProviders();
    const sessions = state.sessions[chat.id] ?? [];
    /** 逐请求花费（`/api/traces/requests`，与执行视图请求行同一份 DB 主源）：柱状图一根 = 一次模型请求 */
    const [requestRows, setRequestRows] = React.useState<TurnRequestView[]>([]);
    const requestPoints = React.useMemo(() => requestCostPoints(requestRows), [requestRows]);
    const [open, setOpen] = React.useState(false);
    const [busy, setBusy] = React.useState<string | null>(null);
    const [note, setNote] = React.useState<string | null>(null);
    /** 操作区的 tab：找回记忆 / 摘要 / 清零（摘要独立 tab 保留，2026-12-17 修订） */
    const [tab, setTab] = React.useState<ContextTab>('recall');
    /** 「摘要」是否开：= 选了摘要 tab（缺省关，2026-12-09） */
    const summarize = tab === 'summary';
    /** 手工压缩保留最近几轮（0 = 压到头）；null = 没拖过 ⇒ 用系统设置的默认保留轮次 */
    const [keepTurns, setKeepTurns] = React.useState<number | null>(null);
    const [estimate, setEstimate] = React.useState<CompactEstimate | null>(null);
    /** 预估默认收起（用户口径：面板里统计类文字喧宾夺主）——点「预估」才展开整体成本与两档 */
    const [showEstimate, setShowEstimate] = React.useState(false);
    /**
     * 压缩按钮的「冷冻期」：点下去后 5 秒内 disable 并显示倒计时。
     *
     * 为什么要它（2026-12-02 用户口径）：受理即返后按钮立刻恢复可点，但界面上一时
     * 看不到因果（消息要等下一个事件帧）—— 人不知道点没点上，会连点。
     */
    const [cooldowns, setCooldowns] = React.useState<Record<string, number>>({});
    const [tick, setTick] = React.useState(() => Date.now());
    const anyCooling = Object.values(cooldowns).some((deadline) => deadline > tick);
    React.useEffect(() => {
        if (!anyCooling) return;
        const timer = setInterval(() => setTick(Date.now()), 250);
        return () => clearInterval(timer);
    }, [anyCooling]);
    const cooldownLeftOf = (botId: string): number =>
        Math.max(0, Math.ceil(((cooldowns[botId] ?? 0) - tick) / 1000));

    // 窗口按**会话实际生效的模型**算：房间没定模型时 session.modelKey 已是 defaultModel，
    // 所以这里不再出现「窗口未知」。每个 bot 各算各的（它们可能各用不同模型）。
    const windowOf = (session: SessionInfo): number | undefined => contextWindowOf(providers, session.modelKey);
    const windowTokens = sessions[0] === undefined ? undefined : windowOf(sessions[0]);

    // 滑条上限 = **bot 当前上下文里的轮数**（取各 bot 最大值）—— 压缩只动这些轮次。
    // 缺省值 = 系统设置里的「默认保留轮次」（`stats.budget.keepTurns`，0 = 压到头）；
    // 拖过滑条就以滑条的值传给后端（2026-12-16 用户：面板里加保留轮次滚动轴）。
    const botTurns = sessions.reduce((max, session) => Math.max(max, session.stats.turns), 0);
    const maxKeep = Math.max(1, botTurns);
    const serverBudget = sessions[0]?.stats.budget?.keepTurns;
    const keep = Math.min(maxKeep, keepTurns ?? serverBudget ?? 0);

    const used = sessions.reduce((sum, session) => sum + session.stats.tokens, 0);
    const ratio = windowTokens === undefined || windowTokens === 0 ? undefined : used / windowTokens;
    const estimateBot = sessions[0]?.botId;

    // 打开面板时拉一次，**只在展开时**定时刷（关着不轮询）：以前 4s 一次在面板关着也照跑，
    // 每次刷新都会 emit 整壳快照 ⇒ 所有订阅 shell 的地方跟着重渲（「聊天性能」那批问题的源头之一）。
    React.useEffect(() => {
        actions.refreshSessions(chat.id);
        if (!open) return;
        const timer = setInterval(() => actions.refreshSessions(chat.id), 4000);
        return () => clearInterval(timer);
    }, [chat.id, open]);

    // 预估：面板开着才拉；滑条拖动会连发，去抖 200ms（预估是只读 RPC，但仍别一个像素一次）
    React.useEffect(() => {
        if (!open || estimateBot === undefined) return;
        const timer = setTimeout(() => {
            void actions
                .estimateCompact(chat.id, estimateBot, { keepTurns: keep, summarize })
                .then((value) => setEstimate(value));
        }, 200);
        return () => clearTimeout(timer);
    }, [open, chat.id, estimateBot, keep, summarize]);

    // 逐请求花费柱状图的数据：只在预估展开时拉，8s 刷一次（历史请求不会变，但新请求会进来）
    React.useEffect(() => {
        if (!open || !showEstimate) return;
        let alive = true;
        const load = async (): Promise<void> => {
            try {
                const res = await fetch(`/api/traces/requests?chat=${encodeURIComponent(chat.id)}&limit=300`, {
                    headers: { accept: 'application/json' },
                });
                if (!res.ok) return;
                const body = (await res.json()) as { requests?: TurnRequestView[] };
                if (alive) setRequestRows(body.requests ?? []);
            } catch {
                /* 读不到就不画历史柱（预估虚柱仍在） */
            }
        };
        void load();
        const timer = setInterval(() => void load(), 8000);
        return () => {
            alive = false;
            clearInterval(timer);
        };
    }, [open, showEstimate, chat.id]);

    /**
     * 发起压缩是**受理即返**：这一下只负责把「要开始压缩了」的消息发出去、叫醒 bot，
     * 不跑任何压缩代码。进展看会话里的消息（能点开看指令原文）与压缩结论卡。
     * RPC 只剩一个用处：报发送失败。
     */
    const compress = async (botId: string) => {
        if (cooldownLeftOf(botId) > 0) return;
        setBusy(botId);
        setNote(null);
        // 先起冷冻期再发 RPC：点下去的那一帧就能看到「5s」在走
        const deadline = Date.now() + 5000;
        setCooldowns((prev) => ({ ...prev, [botId]: deadline }));
        const outcome = await actions.compactSession(chat.id, botId, { keepTurns: keep, summarize });
        setBusy(null);
        if (outcome === null) {
            // 没发出去就不该继续冻着：清掉，让人能立刻重试
            setCooldowns((prev) => ({ ...prev, [botId]: 0 }));
            setNote('压缩没发出去（后端未响应）');
        }
    };

    // 各自受理即返，不必串行：同时叫醒几个 bot 本来就是互不相干的
    const compressAll = () => {
        for (const session of sessions) void compress(session.botId);
    };

    /**
     * 清零（2026-12-16 用户）：彻底截断上下文 —— 不摘要、不发自查指令、不叫醒 bot，
     * 下一轮从零开始。
     */
    const resetContext = async () => {
        setNote(null);
        for (const session of sessions) {
            const outcome = await actions.compactSession(chat.id, session.botId, { reset: true });
            if (outcome === null) {
                setNote('清零没发出去（后端未响应）');
                return;
            }
        }
        actions.refreshSessions(chat.id);
    };

    /** 底部那颗「运行」按钮做什么：压缩 tab → 压缩；清零 tab → 清零。
     *  点完就收起面板（2026-12-16 用户：点击运行后，panel 应该隐藏掉） */
    const run = () => {
        setOpen(false);
        if (tab === 'reset') {
            void resetContext();
            return;
        }
        compressAll();
    };
    const runDisabled = busy !== null || (tab !== 'reset' && anyCooling);

    return (
        <Popover open={open} onOpenChange={setOpen}>
            <PopoverTrigger
                render={
                    <Button
                        variant="outline"
                        size="xs"
                        title={
                            windowTokens === undefined
                                ? `上下文 ${fmt(used)} tok（窗口未知）`
                                : `上下文 ${fmt(used)} / ${fmt(windowTokens)} tok（${Math.round((ratio ?? 0) * 100)}%）`
                        }
                        className="gap-1 text-muted-foreground"
                    />
                }
            >
                {/* 只留圆环 + 百分比（2026-12-03 用户口径：省空间，详情进 hover） */}
                <RadialProgress
                    value={ratio === undefined ? null : Math.min(100, Math.round(ratio * 100))}
                    {...(ratio === undefined ? {} : { tone: toneOf(ratio) })}
                    label={`上下文占用 ${ratio === undefined ? '未知' : `${Math.round(ratio * 100)}%`}`}
                />
                {ratio === undefined ? '—' : `${Math.round(ratio * 100)}%`}
            </PopoverTrigger>

            {/* 底栏在屏幕底部：默认向上弹（side=up），侧栏里那种向下 */}
            <PopoverContent side={side === 'up' ? 'top' : 'bottom'} align="start" className="w-[340px] p-0">
                {sessions.length === 0 ? (
                    <p className="px-3 py-3 text-xs text-muted-foreground">还没有会话（发一条消息再回来看）</p>
                ) : (
                    <>
                        {/* titlebar 区（信息区，卡片上方）：占用信息（百分比 / 轮次 / tokens，不带名字）；
                            右上角是「压缩配置」齿轮按钮（2026-12-16 用户：属于 titlebar，放右上角） */}
                        <div className="flex items-start gap-2 px-3 py-2">
                            <div className="min-w-0 flex-1 space-y-1.5">
                                {sessions.map((session) => (
                                    <InfoRow
                                        key={session.botId}
                                        session={session}
                                        windowTokens={windowOf(session)}
                                    />
                                ))}
                            </div>
                            {onOpenCompactSettings === undefined ? null : (
                                <Button
                                    variant="ghost"
                                    size="icon-xs"
                                    aria-label="压缩配置"
                                    title="压缩配置：到「设置 → 压缩」改默认保留轮次 / 触发线"
                                    onClick={() => {
                                        setOpen(false);
                                        onOpenCompactSettings();
                                    }}
                                    className="shrink-0 text-muted-foreground"
                                >
                                    <Settings />
                                </Button>
                            )}
                        </div>

                        {/* 操作区（与信息区隔开）：三个 tab —— 找回记忆 / 摘要 / 清零（三条互斥的路）。
                            min-h-48 定住最小高度：清零 tab 内容少，不设的话卡片会缩 —— 「飘」（2026-12-16） */}
                        <div className="min-h-48 border-t border-border px-3 py-2">
                            <Tabs
                                value={tab}
                                onValueChange={(value) =>
                                    setTab(value === 'reset' ? 'reset' : value === 'summary' ? 'summary' : 'recall')
                                }
                            >
                                <TabsList className="w-full">
                                    <TabsTrigger value="recall">找回记忆</TabsTrigger>
                                    <TabsTrigger value="summary">摘要</TabsTrigger>
                                    <TabsTrigger value="reset">清零</TabsTrigger>
                                </TabsList>

                                <TabsContent value="recall">
                                    <p className="text-xs leading-relaxed text-muted-foreground">
                                        折叠 + 自查：不调摘要模型，压完发自查指令，让 bot 自己用工具（journal / git / 文件）
                                        把状态找回来。
                                    </p>
                                </TabsContent>
                                <TabsContent value="summary">
                                    <p className="text-xs leading-relaxed text-muted-foreground">
                                        折叠 + 摘要：先让 bot 读原历史写检查点（多一次 LLM 调用），摘要写进折叠说明。
                                    </p>
                                </TabsContent>
                                <TabsContent value="reset">
                                    <p className="text-xs leading-relaxed text-muted-foreground">
                                        彻底截断上下文：不摘要、不发自查指令、不叫醒 bot，下一轮从零开始。
                                    </p>
                                </TabsContent>
                            </Tabs>

                            {/* 轮次滑条 + 预估：只在两个压缩 tab 有（清零 tab 没有） */}
                            {tab !== 'reset' && (
                                <div className="mt-2 space-y-2">
                                    {/* 保留轮次滑条：手工压缩时按滑条传 keepTurns；
                                        没拖过 = 用系统设置的默认保留轮次（0 = 压到头） */}
                                    <div>
                                        <div className="flex items-baseline justify-between text-xs text-muted-foreground">
                                            <span>
                                                保留{' '}
                                                <span className="font-medium text-foreground tabular-nums">
                                                    {keep}
                                                </span>{' '}
                                                轮<span className="opacity-60"> / 共 {maxKeep}</span>
                                            </span>
                                            <span className="text-xs opacity-60">默认 {serverBudget ?? 0}</span>
                                        </div>
                                        <Slider
                                            className="mt-1.5"
                                            min={0}
                                            max={maxKeep}
                                            step={1}
                                            value={keep}
                                            onValueChange={(value) => {
                                                // Base UI：单值滑杆时 value 是 number（多 thumb 才是数组）
                                                if (typeof value === 'number') setKeepTurns(value);
                                            }}
                                            aria-label="压缩时保留最近几轮"
                                        />
                                    </div>

                                    {estimate !== null && (
                                        <div className="text-xs">
                                            <button
                                                type="button"
                                                onClick={() => setShowEstimate((value) => !value)}
                                                aria-expanded={showEstimate}
                                                title={estimateTitle(estimate, summarize)}
                                                className="flex w-full items-center gap-1 text-left text-muted-foreground/60 hover:text-muted-foreground"
                                            >
                                                <span
                                                    className={`size-3 shrink-0 transition-transform ${showEstimate ? 'rotate-90' : ''}`}
                                                    aria-hidden="true"
                                                >
                                                    ▸
                                                </span>
                                                预估
                                            </button>
                                            {showEstimate && (
                                                <div className="mt-1 space-y-1 pl-4 tabular-nums text-muted-foreground/70">
                                                    {/* 两段预估（单值，不画区间）：压缩成本 + 压缩后成本 */}
                                                    <div>
                                                        压缩成本 ≈ {fmt(estimate.compress.tokens)} tok ≈{' '}
                                                        {singleCostText(estimate.compress)}
                                                    </div>
                                                    <div>
                                                        压缩后成本 ≈ {fmt(estimate.after.tokens)} tok ≈{' '}
                                                        {singleCostText(estimate.after)}
                                                    </div>
                                                    <div className="text-amber-600/80">
                                                        单值按缓存过期（全价）估；命中缓存会低很多，缓存时长不可预测
                                                    </div>
                                                    <CostForecastChart
                                                        requests={requestPoints}
                                                        compress={estimate.compress}
                                                        after={estimate.after}
                                                        optionLabel={summarize ? '摘要' : '找回记忆'}
                                                    />
                                                </div>
                                            )}
                                        </div>
                                    )}
                                </div>
                            )}
                            {note !== null && (
                                <p className="mt-2 text-xs text-muted-foreground">{note}</p>
                            )}
                        </div>

                        {/* 底部：两个 tab 共用的一级长按钮「运行」 */}
                        <div className="border-t border-border px-3 py-2">
                            <Button
                                className="w-full"
                                onClick={run}
                                disabled={runDisabled}
                                title={
                                    tab !== 'reset'
                                        ? '按上面的设置压缩上下文'
                                        : '彻底截断上下文：不摘要、不发自查指令、不叫醒 bot；下一轮从零开始'
                                }
                            >
                                运行
                            </Button>
                        </div>
                    </>
                )}
            </PopoverContent>
        </Popover>
    );
}
