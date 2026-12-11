// ContextPanel —— 每个 bot 的**窗口占用** + 手动压缩入口。
//
// 位置：2026-11-24 起在**输入框底栏**（`ComposerBar`，与模型 / 作业同一行）——
// 用户要的是其他 agent 那种形状：上下文、模型、作业都在输入框大框的最底下一行。
// 因此 chip 的弹层默认**向上**开（`side="up"`）：底栏在屏幕底部，向下开没有位置。
//
// 2026-12-01 重做（用户口径：「去掉垃圾文字，只展示关键数据为图示形式」）：
//   每行 = 名字 + 窗口占用条 + 百分比 + 压缩；摘要正文去时间线的压缩结论卡里看。
//
// 2026-12-02 再调（用户四条）：
//   · 「全部压缩」只在**多 bot** 时出现，且放面板最下面；单 bot 不显示；
//   · 每行把关键数字都摆出来：**轮次数 / 已用与窗口 tokens / 百分比**（条只服务一眼比例）；
//   · 保留轮次的滑条上限 = **当前实际轮数**（不到 10 就不给 10），服务端预算比它大时夹住；
//   · 窗口按**会话实际生效的模型**算（房间没定 → 数据根 defaultModel），不再「窗口未知」。
//
// 2026-12-02 另一批：摘要开关 + 两笔压缩成本预估（口径与后端 compactEstimate 同源）。

import { Scissors } from 'lucide-react';
import * as React from 'react';

import { moneyText, type CompactEstimate, type SessionInfo } from '@diy-agent/chat-core';
import type { Room } from '../model';

import { Button, Popover, PopoverContent, PopoverTrigger, RadialProgress, Slider, Switch } from '@diy-agent/ui-shadcn';

import { contextWindowOf } from '../models';
import { actions, useProviders, useStore } from '../store';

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
        summarize
            ? `摘要请求 ≈ 折叠 ${fmt(estimate.foldTokens)} tok 输入 + 约 ${fmt(estimate.summaryTokens)} tok 输出`
            : '不生成摘要：压缩本身不花 LLM 钱',
        '两档 = 命中 prompt cache（cacheRead 价） / 缓存过期（input 全价）',
        `下个请求 = 保留 ${fmt(estimate.retainedTokens)} + 摘要 ${fmt(estimate.summaryTokens)} tok`,
        '估算口径与压缩判据同源，不是 provider 账单',
    ];
    return lines.join('\n');
}

/** 一个 bot 的两行：名字 + 条 + 百分比 + 压缩；第二行把轮次/tokens/窗口摆出来 */
function Row({
    session,
    windowTokens,
    busy,
    cooldownLeft,
    onCompact,
}: {
    session: SessionInfo;
    /** 该会话实际生效模型的窗口（token）；未知 = 画空轨、不猜数 */
    windowTokens: number | undefined;
    /** RPC 还没返回（很短，只防连点） */
    busy: boolean;
    /** 冷冻期还剩几秒（0 = 不在冷冻）；按钮上跑倒计时，让人知道"点过了、在等" */
    cooldownLeft: number;
    onCompact: () => void;
}) {
    const { stats } = session;
    const used = stats.tokens;
    const ratio = windowTokens === undefined || windowTokens === 0 ? undefined : used / windowTokens;
    const pct = ratio === undefined ? undefined : Math.round(ratio * 100);
    return (
        <div className="flex items-center gap-2 border-t px-3 py-2">
            <span className="w-14 shrink-0 truncate text-xs font-medium" title={session.name}>
                {session.name}
            </span>
            <RadialProgress
                value={pct === undefined ? null : Math.min(100, pct)}
                {...(ratio === undefined ? {} : { tone: toneOf(ratio) })}
                label={`${session.name} 的窗口占用 ${pct === undefined ? '未知' : `${pct}%`}`}
            />
            <span className="w-9 shrink-0 text-right text-xs tabular-nums text-muted-foreground">
                {pct === undefined ? '—' : `${pct}%`}
            </span>
            <span
                className="min-w-0 flex-1 truncate text-xs tabular-nums text-muted-foreground"
                title={windowTokens === undefined ? `${used} tok（窗口未知）` : `${used} / ${windowTokens} tok`}
            >
                {stats.turns} 轮 · {fmt(used)}
                {windowTokens === undefined ? '' : ` / ${fmt(windowTokens)}`}
            </span>
            <Button
                variant="outline"
                size="xs"
                onClick={onCompact}
                disabled={busy || cooldownLeft > 0}
                title="发压缩指令叫醒 bot（它自己读历史写检查点并落盘）"
                className="shrink-0 gap-1"
            >
                <Scissors className="size-3" />
                {busy ? '已发出' : cooldownLeft > 0 ? `${cooldownLeft}s` : '压缩'}
            </Button>
        </div>
    );
}

export function ContextPanel({ room, side = 'up' }: { room: Room; side?: 'up' | 'down' }) {
    const state = useStore();
    const providers = useProviders();
    const sessions = state.sessions[room.id] ?? [];
    const [open, setOpen] = React.useState(false);
    const [busy, setBusy] = React.useState<string | null>(null);
    const [note, setNote] = React.useState<string | null>(null);
    /** 压缩用：保留最近几轮（0 = 压到头）。滑块默认取服务端预算（现在缺省就是 0） */
    const [keepTurns, setKeepTurns] = React.useState<number | null>(null);
    /**
     * 「摘要」开关：**默认关**（用户 2026-12-09：压缩默认不取摘要）。
     * 关 = 只折叠、不调 LLM，压完叫醒 bot 用工具自查把状态找回来（`selfcheckInstruction`）。
     */
    const [summarize, setSummarize] = React.useState(false);
    const [estimate, setEstimate] = React.useState<CompactEstimate | null>(null);
    /** 预估默认收起（用户口径：面板里统计类文字喧宾夺主）——点「预估」才展开两笔与下个请求 */
    const [showEstimate, setShowEstimate] = React.useState(false);
    /**
     * 压缩按钮的「冷冻期」：点下去后 5 秒内 disable 并显示倒计时。
     *
     * 为什么要它（2026-12-02 用户口径）：受理即返后按钮立刻恢复可点，但界面上一时
     * 看不到因果（消息要等下一个事件帧）—— 人不知道点没点上，会连点。倒计时把
     * 「点了、在等」这件事直接画在按钮上。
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

    // 滑条上限 = **bot 当前上下文里的轮数**（取各 bot 最大值）—— 压缩只动这些轮次；
    // 房间条目里被折叠掉的旧轮不算（拿它当上限会给出并不存在的轮次）。
    const botTurns = sessions.reduce((max, session) => Math.max(max, session.stats.turns), 0);
    const maxKeep = Math.max(1, botTurns);
    const serverBudget = sessions[0]?.stats.budget?.keepTurns;
    // 缺省保留 0 轮（与服务端 `DEFAULT_BUDGET` 同一个口径：「压到头 + 靠自查找回状态」）
    const keep = Math.min(maxKeep, keepTurns ?? serverBudget ?? 0);

    const used = sessions.reduce((sum, session) => sum + session.stats.tokens, 0);
    const ratio = windowTokens === undefined || windowTokens === 0 ? undefined : used / windowTokens;
    const estimateBot = sessions[0]?.botId;

    // 打开面板时拉一次，**只在展开时**定时刷（关着不轮询）：以前 4s 一次在面板关着也照跑，
    // 每次刷新都会 emit 整壳快照 ⇒ 所有订阅 shell 的地方跟着重渲（「聊天性能」那批问题的源头之一）。
    React.useEffect(() => {
        actions.refreshSessions(room.id);
        if (!open) return;
        const timer = setInterval(() => actions.refreshSessions(room.id), 4000);
        return () => clearInterval(timer);
    }, [room.id, open]);

    // 预估：面板开着才拉；滑条拖动会连发，去抖 200ms（预估是只读 RPC，但仍别一个像素一次）
    React.useEffect(() => {
        if (!open || estimateBot === undefined) return;
        const timer = setTimeout(() => {
            void actions
                .estimateCompact(room.id, estimateBot, { keepTurns: keep, summarize })
                .then((value) => setEstimate(value));
        }, 200);
        return () => clearTimeout(timer);
    }, [open, room.id, estimateBot, keep, summarize]);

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
        const outcome = await actions.compactSession(room.id, botId, { keepTurns: keep, summarize });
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
                <div className="flex items-center gap-3 border-t px-3 py-2">
                    <label className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
                        摘要
                        <Switch
                            checked={summarize}
                            onCheckedChange={(checked) => setSummarize(checked)}
                            title={summarize ? '生成检查点摘要（多一次 LLM 调用）' : '不生成摘要：只折叠，省掉总结那次调用'}
                            aria-label="压缩时生成摘要"
                        />
                    </label>
                    <span className="shrink-0 text-xs whitespace-nowrap text-muted-foreground">
                        保留 {keep} 轮
                        <span className="opacity-60"> / 共 {maxKeep}</span>
                    </span>
                    <Slider
                        min={0}
                        max={maxKeep}
                        step={1}
                        value={keep}
                        onValueChange={(value) => {
                            // Base UI 的值可能是数组（多 thumb）；这里只有单值
                            if (typeof value === 'number') setKeepTurns(value);
                        }}
                        aria-label="压缩时保留最近几轮"
                        className="flex-1"
                    />
                </div>

                {estimate !== null && (
                    <div className="border-t px-3 py-1 text-xs">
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
                            <div className="mt-1 space-y-0.5 pl-4 tabular-nums text-muted-foreground/60">
                                <div>
                                    {summarize
                                        ? `压缩 ≈ ${estimate.summaryCostCached === undefined ? '—' : moneyText(estimate.summaryCostCached)}（缓存） / ${estimate.summaryCostUncached === undefined ? '—' : moneyText(estimate.summaryCostUncached)}`
                                        : '压缩 $0（不生成摘要）'}
                                </div>
                                <div>
                                    下个请求 ≈ {fmt(estimate.nextTokens)} tok ≈{' '}
                                    {estimate.nextCost === undefined ? '—' : moneyText(estimate.nextCost)}
                                </div>
                            </div>
                        )}
                    </div>
                )}

                {sessions.length === 0 ? (
                    <p className="border-t px-3 py-3 text-xs text-muted-foreground">还没有会话（发一条消息再回来看）</p>
                ) : (
                    sessions.map((session) => (
                        <Row
                            key={session.botId}
                            session={session}
                            windowTokens={windowOf(session)}
                            busy={busy === session.botId}
                            cooldownLeft={cooldownLeftOf(session.botId)}
                            onCompact={() => void compress(session.botId)}
                        />
                    ))
                )}

                {/* 单 bot 时「全部压缩」= 那一行自己的压缩，不重复摆；多 bot 才需要，放最下面 */}
                {sessions.length > 1 && (
                    <div className="border-t px-3 py-2">
                        <Button
                            variant="outline"
                            size="xs"
                            onClick={compressAll}
                            disabled={busy !== null || sessions.some((session) => cooldownLeftOf(session.botId) > 0)}
                            className="w-full"
                        >
                            全部压缩
                        </Button>
                    </div>
                )}

                {note !== null && <p className="border-t px-3 py-2 text-xs text-muted-foreground">{note}</p>}
            </PopoverContent>
        </Popover>
    );
}
