// WorkflowBotsRoster.tsx —— 工作流页右栏的「bot 名册」（2026-12-06 用户拍板选 C）。
//
// 用户的抱怨是一句话：「工作流页面没有压缩按钮，需要先设计如何列出 bot 及各自的上下文窗口，
// 压缩按钮放哪里，模型配置放哪里，后台任务，花费都没有」。三变体草稿（
// `docs/demo/2026-12-06-workflow-bot-panels.html`）里定的是**竖排名册**：
//   · 一行一个席位：名字 + 状态 + 窗口占用条 + 百分比 + **压缩键**（一眼看得见，不再藏进弹层）；
//   · 选中一行 → 就地展开该席位的参数：模型（点开可改，实例级）/ 窗口明细 / 花费 / 作业 /
//     压缩（保留轮次 + 摘要开关 + 预估）。
//
// 为什么不是「输入框上方一张参数卡」（草稿的 A）：那是七行表格，纵向吃掉约 250px；
// 名册是竖排的一列，代价是横向挤对话区 —— 用户看过两种摆法后选了竖排。
//
// 数据各归各的源（**不新算一份**）：
//   · 席位名单 ← `flow.status` 的 `bots`（阶段 id → bot id）+ 阶段顺序（用户名就是阶段名）
//   · 窗口占用 ← `chat.sessions` 的 `stats`（tokens 与压缩判据同一口径）
//   · 花费 ← `usage.summary({groupBy:'bot', roomId})`；`unpricedTurns > 0` 标 †（无价轮不算 0）
//     —— **必须带 roomId**：不带时是全实例按 bot 合，房间里的主 bot 会把它在所有房间的
//     花费都算到这一格上（2026-12-08 用户报的「bot 的消费统计有问题」就是这个）
//   · 作业 ← `jobs.list`，按 `origin.taskUri` 的 `#<botId>` 收窄（工作流 7 个 bot 混着数等于没数）
//
// 与 `ContextPanel`（底栏那枚圆环 chip 的弹层）的关系：那个留着给**单 bot / 任务房**用；
// 本组件是多 bot 的常显形态。两者调的是同一条 RPC（`chat.compact` / `chat.compactEstimate`）。

import { ChevronDown, PanelRight, PanelRightClose, Scissors } from 'lucide-react';
import * as React from 'react';

import { moneyText } from '@diy-agent/chat-core';
import type { CompactEstimate, SessionInfo } from '@diy-agent/chat-core';
import type { JobRunRow } from '@diy-agent/chat-transport-rpc';
import {
    BotAvatar,
    Modal,
    ModelChip,
    ModelSelectPanel,
    STATE_TEXT,
    belongsToBot,
    contextWindowLabel,
    contextWindowOf,
    diy2,
    useBotRows,
    useProviders,
} from '@diy-agent/entity-chat';
import { Button, Progress, Slider, Switch } from '@diy-agent/ui-shadcn';

/** 收起状态的存储键（`localStorage`；与侧栏那个开关同一做法：读失败退回展开） */
const COLLAPSED_KEY = 'diy2:workflow-bots-roster-collapsed';

/** 窗口占用 → 三档色（DESIGN §1 的状态色：常规 / 接近阈值 / 超限） */
function toneOf(ratio: number): 'primary' | 'amber' | 'destructive' {
    if (ratio >= 0.95) return 'destructive';
    if (ratio >= 0.8) return 'amber';
    return 'primary';
}

/** 窗口动辄 1M：一行里「1048.6k」太长，到 M 就换单位 */
function fmtTokens(value: number): string {
    if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
    return value >= 1000 ? `${(value / 1000).toFixed(1)}k` : String(value);
}

/**
 * 作业时长一格宽的量级文本。
 *
 * 与 `JobsChip` 的 `fmtDur` 同义 —— 那边是模块私有函数（不对外），这里只要「一格」的版本，
 * 所以没为了它去扩 package 的出口面。
 */
function durText(ms: number): string {
    const total = Math.max(0, Math.round(ms / 1000));
    if (total < 60) return `${String(total)}s`;
    const minutes = Math.floor(total / 60);
    if (minutes < 60) return `${String(minutes)}m`;
    return `${String(Math.floor(minutes / 60))}h`;
}

/** 席位：一个「阶段 → bot」的落位（外加房间里不属于任何阶段的主 bot） */
interface Seat {
    botId: string;
    /** 显示名：阶段名（dev → 实现）；主 bot 用 bot 自己的名字 */
    name: string;
    /** 阶段 id；主 bot 没有 */
    stage?: string;
}

export function WorkflowBotsRoster({
    roomId,
    stages,
    bots,
    currentStage,
}: {
    roomId: string;
    /** 阶段序列（顺序 = 名册顺序：spec 里的阶段顺序，不按名字排） */
    stages: ReadonlyArray<{ id: string; name: string }>;
    /** `flow.status` 的 `bots`（阶段 id → bot id） */
    bots: Record<string, string>;
    /** 当前阶段：那一行画成「当前」 */
    currentStage: string | null;
}): React.JSX.Element {
    /**
     * 收起 / 展开整个名册（持久化到 localStorage，与侧栏那条开关同一做法）。
     *
     * 为什么要它：300px 的第三栅在 1200 宽的窗里把对话区压到 244px（实测）——
     * 读消息时就应该能把它收走，回到「需求文档 + 对话」两栅。缺省**展开**，
     * 因为用户要的首先是「看得见压缩键」。
     */
    const [collapsed, setCollapsed] = React.useState(() => {
        try {
            return localStorage.getItem(COLLAPSED_KEY) === '1';
        } catch {
            return false;
        }
    });
    const toggleCollapsed = (next: boolean): void => {
        setCollapsed(next);
        try {
            localStorage.setItem(COLLAPSED_KEY, next ? '1' : '0');
        } catch {
            /* 隐私模式 / 配额满：本端不记，本轮照常生效 */
        }
    };
    const providers = useProviders();
    const { rows: botRows } = useBotRows(true);
    const [sessions, setSessions] = React.useState<SessionInfo[]>([]);
    const [jobs, setJobs] = React.useState<JobRunRow[]>([]);
    const [costs, setCosts] = React.useState<Map<string, { cost: number; unpriced: number }>>(new Map());
    const [open, setOpen] = React.useState<string | null>(null);
    const [picking, setPicking] = React.useState<string | null>(null);
    const [note, setNote] = React.useState<string | null>(null);
    /** 压缩用：保留最近几轮（0 = 压到头）。缺省取服务端的预算，滑条上限 = 该席位当前轮数 */
    const [keepTurns, setKeepTurns] = React.useState<number | null>(null);
    const [summarize, setSummarize] = React.useState(true);
    const [estimate, setEstimate] = React.useState<CompactEstimate | null>(null);
    /** 点过之后 5 秒冷冻：受理即返，界面上看不到因果会让人连点（与 ContextPanel 同一条口径） */
    const [cooldowns, setCooldowns] = React.useState<Record<string, number>>({});
    const [tick, setTick] = React.useState(() => Date.now());

    // ── 席位名单：阶段顺序优先，再补房间里不属于任何阶段的成员（主 bot 排第一） ──
    const seats = React.useMemo<Seat[]>(() => {
        const stageSeats: Seat[] = stages
            .filter((stage) => bots[stage.id] !== undefined)
            .map((stage) => ({ botId: bots[stage.id] ?? '', name: stage.name, stage: stage.id }));
        const taken = new Set(stageSeats.map((seat) => seat.botId));
        const others = botRows
            .filter((row) => row.roomId === roomId && !taken.has(row.botId))
            .map((row) => ({ botId: row.botId, name: row.botName }));
        return [...others, ...stageSeats];
    }, [stages, bots, botRows, roomId]);

    const sessionOf = (botId: string): SessionInfo | undefined => sessions.find((session) => session.botId === botId);
    const rowOf = (botId: string) => botRows.find((row) => row.botId === botId && row.roomId === roomId);
    const jobsOf = (botId: string): JobRunRow[] =>
        jobs.filter((job) => belongsToBot(job, botId) && job.origin?.taskUri?.split('#')[0] === roomId);

    // ── 拉数：会话 4s、作业 5s、花费 15s（预估只在展开时拉）──
    React.useEffect(() => {
        let alive = true;
        const pullSessions = (): void => {
            void diy2
                .sessions(roomId)
                .then((list) => {
                    if (alive) setSessions(list);
                })
                .catch(() => undefined);
        };
        const pullJobs = (): void => {
            void diy2.jobs
                .list()
                .then((back) => {
                    if (alive) setJobs(back.rows);
                })
                .catch(() => undefined);
        };
        const pullCosts = (): void => {
            /*
             * **必须带 roomId**（2026-12-08 用户报「bot 的消费统计有问题」）。
             *
             * `groupBy:'bot'` 不带范围时是**全实例**按 bot 合，而房间里的主 bot（任务助手）
             * 会被借到它名下每个工作流房跑 —— 名册上那个数字于是成了「它这辈子花过多少」。
             * 实测 fl-01a25142 的 dev 席位显示 $14.5，而该 bot 那 358 轮里只有 4 轮发生在这间。
             */
            void diy2.usage
                .summary({ groupBy: 'bot', roomId })
                .then((summary) => {
                    if (!alive) return;
                    const map = new Map<string, { cost: number; unpriced: number }>();
                    for (const bucket of summary.buckets) {
                        map.set(bucket.key, { cost: bucket.cost, unpriced: bucket.unpricedTurns });
                    }
                    setCosts(map);
                })
                .catch(() => undefined);
        };
        pullSessions();
        pullJobs();
        pullCosts();
        const sessionsTimer = setInterval(pullSessions, 4000);
        const jobsTimer = setInterval(pullJobs, 5000);
        const costsTimer = setInterval(pullCosts, 15000);
        return () => {
            alive = false;
            clearInterval(sessionsTimer);
            clearInterval(jobsTimer);
            clearInterval(costsTimer);
        };
    }, [roomId]);

    const anyCooling = Object.values(cooldowns).some((deadline) => deadline > tick);
    React.useEffect(() => {
        if (!anyCooling) return;
        const timer = setInterval(() => setTick(Date.now()), 250);
        return () => clearInterval(timer);
    }, [anyCooling]);
    const cooldownLeftOf = (botId: string): number => Math.max(0, Math.ceil(((cooldowns[botId] ?? 0) - tick) / 1000));

    const openSession = open === null ? undefined : sessionOf(open);
    const maxKeep = Math.max(1, openSession?.stats.turns ?? 1);
    const keep = Math.min(maxKeep, keepTurns ?? openSession?.stats.budget.keepTurns ?? 2);

    // 预估：跟着展开的那一行走（只读 RPC；滑条拖动会连发，去抖 200ms）
    React.useEffect(() => {
        if (open === null) {
            setEstimate(null);
            return;
        }
        const timer = setTimeout(() => {
            void diy2.compactEstimate(roomId, open, { keepTurns: keep, summarize }).then(
                (value) => setEstimate(value),
                () => setEstimate(null),
            );
        }, 200);
        return () => clearTimeout(timer);
    }, [roomId, open, keep, summarize]);

    /**
     * 发起压缩 = **受理即返**：只发消息叫醒那个 bot（压缩由它自己那一轮调工具完成）。
     * 这里不刷会话 —— 被叫醒的还没开跑，刷也是旧数字；进展看时间线里的压缩结论卡。
     */
    const compress = (botId: string): void => {
        if (cooldownLeftOf(botId) > 0) return;
        setNote(null);
        setCooldowns((prev) => ({ ...prev, [botId]: Date.now() + 5000 }));
        void diy2.compact(roomId, botId, { keepTurns: keep, summarize }).catch((reason: unknown) => {
            setCooldowns((prev) => ({ ...prev, [botId]: 0 }));
            setNote(`压缩没发出去：${reason instanceof Error ? reason.message : String(reason)}`);
        });
    };

    const saveModel = (botId: string, key: string): void => {
        void diy2.botProfiles
            .setBotModel({ botId, modelKey: key === '' ? null : key })
            .then(() => setPicking(null))
            .catch((reason: unknown) =>
                setNote(`模型没改成：${reason instanceof Error ? reason.message : String(reason)}`),
            );
    };

    // 合计：由各行求和，不另算一份（窗口按各席位自己的模型算，所以只在都有窗口时给总量）
    const totalTokens = seats.reduce((sum, seat) => sum + (sessionOf(seat.botId)?.stats.tokens ?? 0), 0);
    const totalCost = [...costs.entries()]
        .filter(([botId]) => seats.some((seat) => seat.botId === botId))
        .reduce((sum, [, value]) => sum + value.cost, 0);
    const totalUnpriced = [...costs.entries()]
        .filter(([botId]) => seats.some((seat) => seat.botId === botId))
        .reduce((sum, [, value]) => sum + value.unpriced, 0);

    const pickingSeat = seats.find((seat) => seat.botId === picking);
    /** 有没有任何席位真的算出了钱：全是无价轮时合计写 `—`，不写 `$0`（后者读成「不要钱」） */
    const anyPriced = [...costs.entries()].some(
        ([botId, value]) => value.cost > 0 && seats.some((seat) => seat.botId === botId),
    );

    // 收起：只留一条竖条，一点就开 —— 对话区要宽的时候不必去找设置
    if (collapsed) {
        return (
            <div className="flex w-8 shrink-0 flex-col items-center gap-2 border-l border-border bg-muted/10 py-2">
                <Button
                    variant="ghost"
                    size="xs"
                    onClick={() => toggleCollapsed(false)}
                    title={`展开 bot 名册（${String(seats.length)} 席：窗口 / 压缩 / 模型 / 花费 / 作业）`}
                    aria-label="展开 bot 名册"
                    className="gap-1 p-0"
                >
                    <PanelRight className="size-3.5" />
                </Button>
                <span className="text-xs tabular-nums text-muted-foreground">{String(seats.length)}</span>
            </div>
        );
    }

    return (
        <aside className="flex w-75 shrink-0 flex-col border-l border-border bg-muted/10">
            <div className="flex items-center gap-1.5 border-b border-border px-2.5 py-1.5 text-xs text-muted-foreground">
                <span className="font-medium text-foreground">Bot</span>
                <span className="tabular-nums">{String(seats.length)} 席</span>
                <span className="ml-auto tabular-nums" title="本 run 各席位上下文加起来（每个席位窗口按自己的模型算）">
                    上下文 {fmtTokens(totalTokens)}
                </span>
                <Button
                    variant="ghost"
                    size="xs"
                    onClick={() => toggleCollapsed(true)}
                    title="收起名册（把宽度还给对话）"
                    aria-label="收起 bot 名册"
                    className="p-0"
                >
                    <PanelRightClose className="size-3.5" />
                </Button>
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto">
                {seats.length === 0 && (
                    <p className="px-3 py-3 text-xs text-muted-foreground">这个 run 还没有席位（起跑后回来）</p>
                )}
                {seats.map((seat) => {
                    const session = sessionOf(seat.botId);
                    const row = rowOf(seat.botId);
                    const modelKey = row?.modelKey ?? session?.modelKey ?? '';
                    // 窗口按**这个席位实际生效的模型**算（各用各的模型，不能拿第一个的充数）
                    const windowTokens = contextWindowOf(providers, modelKey);
                    const used = session?.stats.tokens ?? 0;
                    const ratio = windowTokens === undefined || windowTokens === 0 ? undefined : used / windowTokens;
                    const pct = ratio === undefined ? undefined : Math.round(ratio * 100);
                    const cost = costs.get(seat.botId);
                    const myJobs = jobsOf(seat.botId);
                    const runningJobs = myJobs.filter((job) => job.state === 'running');
                    const expanded = open === seat.botId;
                    const isCurrent = seat.stage !== undefined && seat.stage === currentStage;
                    const cooling = cooldownLeftOf(seat.botId);
                    return (
                        <div key={seat.botId} className="border-b border-border/60">
                            <div
                                className={`flex items-start gap-1.5 px-2 py-1.5 ${
                                    expanded ? 'bg-accent/40' : isCurrent ? 'bg-sky-500/5' : ''
                                }`}
                            >
                                <button
                                    type="button"
                                    onClick={() => setOpen(expanded ? null : seat.botId)}
                                    aria-expanded={expanded}
                                    title="展开这个席位的参数（模型 / 窗口 / 花费 / 作业 / 压缩设置）"
                                    className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                                >
                                    <BotAvatar
                                        author={{
                                            id: seat.botId,
                                            name: seat.name,
                                            color: row?.botColor ?? '#9ca3af',
                                            role: 'bot',
                                        }}
                                        roomId={roomId}
                                        size={18}
                                    />
                                    <span className="flex min-w-0 flex-1 flex-col">
                                        <span className="flex items-center gap-1">
                                            <span className="truncate text-xs font-medium" title={seat.name}>
                                                {seat.name}
                                            </span>
                                            {isCurrent && (
                                                <span className="size-1.5 shrink-0 rounded-full bg-sky-400" />
                                            )}
                                            <span className="truncate text-xs text-muted-foreground">
                                                {row === undefined ? '' : (STATE_TEXT[row.state] ?? row.state)}
                                            </span>
                                            <ChevronDown
                                                className={`ml-auto size-3 shrink-0 text-muted-foreground transition-transform ${
                                                    expanded ? '' : '-rotate-90'
                                                }`}
                                            />
                                        </span>
                                        <span className="mt-0.5 flex items-center gap-1">
                                            <Progress
                                                value={pct === undefined ? null : Math.min(100, pct)}
                                                {...(ratio === undefined ? {} : { tone: toneOf(ratio) })}
                                                aria-label={`${seat.name} 的窗口占用`}
                                                className="w-14"
                                            />
                                            <span className="tabular-nums text-xs text-muted-foreground">
                                                {fmtTokens(used)}
                                            </span>
                                            <span className="tabular-nums text-xs text-muted-foreground/70">
                                                {pct === undefined ? '—' : `${String(pct)}%`}
                                            </span>
                                        </span>
                                    </span>
                                </button>
                                {/* 压缩键**常显**：用户要的就是「一眼看得见」（不再藏进底栏弹层） */}
                                <Button
                                    variant="outline"
                                    size="xs"
                                    onClick={() => compress(seat.botId)}
                                    disabled={cooling > 0}
                                    title="发压缩指令叫醒这个 bot（它自己读历史写检查点并落盘）"
                                    className="mt-0.5 shrink-0 gap-1"
                                >
                                    <Scissors className="size-3" />
                                    {cooling > 0 ? `${String(cooling)}s` : '压缩'}
                                </Button>
                            </div>

                            {expanded && (
                                <div className="flex flex-col gap-1 border-t border-border/60 bg-muted/20 px-2.5 py-1.5 text-xs">
                                    {/* 每行一带标签：`w-8` 是刻度（32px，够「模型」二字），不写任意值 */}
                                    <div className="flex items-baseline gap-1">
                                        <span className="w-8 shrink-0 text-muted-foreground">模型</span>
                                        <span className="flex min-w-0 flex-wrap items-center gap-1">
                                            <ModelChip value={modelKey} onClick={() => setPicking(seat.botId)} />
                                            <span className="text-muted-foreground">
                                                {contextWindowLabel(providers, modelKey)}
                                            </span>
                                        </span>
                                    </div>
                                    <div className="flex items-baseline gap-1">
                                        <span className="w-8 shrink-0 text-muted-foreground">窗口</span>
                                        <span className="min-w-0 tabular-nums text-muted-foreground">
                                            {fmtTokens(used)}
                                            {windowTokens === undefined
                                                ? '（窗口未知）'
                                                : ` / ${fmtTokens(windowTokens)} · ${String(pct ?? 0)}%`}
                                            {` · ${String(session?.stats.turns ?? 0)} 轮`}
                                        </span>
                                    </div>
                                    <div className="flex items-baseline gap-1">
                                        <span
                                            className="w-8 shrink-0 text-muted-foreground"
                                            title="**本 run** 的花费（按这个房间收窄，不是这个 bot 在所有房间的总计）"
                                        >
                                            花费
                                        </span>
                                        <span className="min-w-0 tabular-nums text-muted-foreground">
                                            {cost === undefined ? '—' : moneyText(cost.cost)}
                                            {cost !== undefined && cost.unpriced > 0 && (
                                                <span
                                                    className="text-amber-500"
                                                    title={`这 ${String(cost.unpriced)} 轮的模型目录里没有价目 —— 上面的金额是下界，不是真值`}
                                                >
                                                    †{String(cost.unpriced)} 轮无价
                                                </span>
                                            )}
                                        </span>
                                    </div>
                                    <div className="flex items-baseline gap-1">
                                        <span className="w-8 shrink-0 text-muted-foreground">作业</span>
                                        <span className="min-w-0 text-muted-foreground">
                                            {runningJobs.length === 0 ? (
                                                '没有在跑的'
                                            ) : (
                                                <span
                                                    className="flex flex-col"
                                                    title={runningJobs.map((job) => job.command).join('\n')}
                                                >
                                                    {runningJobs.map((job) => (
                                                        <span key={job.id} className="truncate tabular-nums">
                                                            {durText(Date.now() - job.startedAt)} ·{' '}
                                                            {(job.title ?? job.command).split('\n')[0]}
                                                        </span>
                                                    ))}
                                                </span>
                                            )}
                                        </span>
                                    </div>
                                    <div className="flex items-baseline gap-1">
                                        <span className="w-8 shrink-0 text-muted-foreground">压缩</span>
                                        <span className="flex min-w-0 flex-col gap-1">
                                            <span className="flex items-center gap-2">
                                                <label className="flex shrink-0 items-center gap-1 text-muted-foreground">
                                                    摘要
                                                    <Switch
                                                        checked={summarize}
                                                        onCheckedChange={(checked) => setSummarize(checked)}
                                                        title={
                                                            summarize
                                                                ? '生成检查点摘要（多一次 LLM 调用）'
                                                                : '不生成摘要：只折叠，省掉总结那次调用'
                                                        }
                                                        aria-label="压缩时生成摘要"
                                                    />
                                                </label>
                                                <span className="shrink-0 whitespace-nowrap text-muted-foreground tabular-nums">
                                                    保留 {String(keep)} / {String(maxKeep)} 轮
                                                </span>
                                                <Slider
                                                    min={0}
                                                    max={maxKeep}
                                                    step={1}
                                                    value={keep}
                                                    onValueChange={(value) => {
                                                        if (typeof value === 'number') setKeepTurns(value);
                                                    }}
                                                    aria-label="压缩时保留最近几轮"
                                                    className="min-w-16 flex-1"
                                                />
                                            </span>
                                            <span className="text-muted-foreground/70 tabular-nums">
                                                {estimate === null
                                                    ? '预估中…'
                                                    : summarize
                                                      ? `折叠 ${fmtTokens(estimate.foldTokens)} · 下个请求 ${fmtTokens(estimate.nextTokens)} ≈ ${estimate.nextCost === undefined ? '—' : moneyText(estimate.nextCost)}`
                                                      : `折叠 ${fmtTokens(estimate.foldTokens)} · 压缩 $0（不生成摘要）`}
                                            </span>
                                        </span>
                                    </div>
                                </div>
                            )}
                        </div>
                    );
                })}
            </div>

            <div className="flex items-center gap-2 border-t border-border px-2.5 py-1.5 text-xs text-muted-foreground">
                <span
                    className="tabular-nums"
                    title="本 run 所有席位的花费合计（按这个房间收窄；无价轮不计入金额，只标 †）"
                >
                    合计 {anyPriced ? moneyText(totalCost) : '—'}
                    {totalUnpriced > 0 && <span className="text-amber-500">†</span>}
                </span>
                {seats.length > 1 && (
                    <Button
                        variant="outline"
                        size="xs"
                        onClick={() => {
                            for (const seat of seats) compress(seat.botId);
                        }}
                        disabled={seats.some((seat) => cooldownLeftOf(seat.botId) > 0)}
                        className="ml-auto gap-1"
                    >
                        <Scissors className="size-3" />
                        全部压缩
                    </Button>
                )}
            </div>

            {note !== null && <p className="border-t border-border px-2.5 py-1.5 text-xs text-destructive">{note}</p>}

            {picking !== null && (
                <Modal title={`${pickingSeat?.name ?? ''} 的模型`} onClose={() => setPicking(null)}>
                    <ModelSelectPanel
                        current={rowOf(picking)?.modelKey ?? ''}
                        onPick={(key) => saveModel(picking, key)}
                        onClose={() => setPicking(null)}
                    />
                </Modal>
            )}
        </aside>
    );
}
