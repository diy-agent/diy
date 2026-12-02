// ContextPanel —— 每个 bot 的**窗口占用** + 手动压缩入口。
//
// 位置：2026-11-24 起在**输入框底栏**（`ComposerBar`，与模型 / 作业同一行）——
// 用户要的是其他 agent 那种形状：上下文、模型、作业都在输入框大框的最底下一行。
// 因此 chip 的弹层默认**向上**开（`side="up"`）：底栏在屏幕底部，向下开没有位置。
//
// 2026-12-01 重做（用户口径：「去掉垃圾文字，只展示关键数据为图示形式」）：
//   每行只有：名字 + **窗口占用条** + 百分比 + 压缩按钮；数字进 tooltip，摘要正文去时间线
//   的压缩结论卡里看（那才是它真实发生的位置，面板不再重复一份）。
//   「保留最近几轮」用**拖拉条**（区别于裸数字输入）；范围按会话实际轮数走（上限 = 总轮数）。
//
// 2026-12-02 加两件（用户要求）：
//   · 「摘要」开关：关 = 不生成摘要（省掉总结那次 LLM 调用），指令改让 bot 自己重新查日志
//     恢复状态；对应的成本显示也不同（压缩 $0）。
//   · 成本预估：压缩那笔按**两档**算 —— 命中 prompt cache（被折叠的历史是上一请求的前缀）
//     与缓存过期（全价）；外加「压缩后下一次请求 ≈ 保留区 + 摘要」。口径与真压缩同源
//     （后端 `compactEstimate`：同一份 token 估算 + 同一份价目），不是另编的数。

import { Gauge, Scissors } from 'lucide-react';
import * as React from 'react';

import { moneyText, type CompactEstimate, type Room, type SessionInfo } from '@diy-agent/chat-core';

import { Button, Popover, PopoverContent, PopoverTrigger, Progress, Slider, Switch } from '@diy-agent/ui-shadcn';

import { contextWindowOf } from '../models';
import { actions, conversationOf, useBotProfiles, useProviders, useStore } from '../store';

function fmt(value: number): string {
    return value >= 1000 ? `${(value / 1000).toFixed(1)}k` : String(value);
}

/** 占用比例 → 三档色（DESIGN §1 的状态色：常规 / 接近阈值 / 超限） */
function toneOf(ratio: number): 'primary' | 'amber' | 'destructive' {
    if (ratio >= 0.95) return 'destructive';
    if (ratio >= 0.8) return 'amber';
    return 'primary';
}

/** 预估文案：一行说清两笔压缩成本 / 下个请求规模；明细进 tooltip */
function estimateLine(estimate: CompactEstimate, summarize: boolean): string {
    const cost = (value: number | undefined): string => (value === undefined ? '—' : moneyText(value));
    if (!summarize) {
        return `压缩 $0（不生成摘要） · 下个请求 ≈ ${fmt(estimate.nextTokens)} tok ≈ ${cost(estimate.nextCost)}`;
    }
    return (
        `压缩 ≈ ${cost(estimate.summaryCostCached)}（缓存） / ${cost(estimate.summaryCostUncached)} · ` +
        `下个请求 ≈ ${fmt(estimate.nextTokens)} tok`
    );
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

/** 一个 bot 的窗口占用：名字 + 横条 + 百分比 + 压缩。这是面板里唯一的正文行 */
function Row({
    session,
    windowTokens,
    busy,
    onCompact,
}: {
    session: SessionInfo;
    /** 该房间的窗口（token）；未知 = 画空轨、不猜数 */
    windowTokens: number | undefined;
    /** RPC 还没返回（很短，只防连点） */
    busy: boolean;
    onCompact: () => void;
}) {
    const used = session.stats.tokens;
    const ratio = windowTokens === undefined || windowTokens === 0 ? undefined : used / windowTokens;
    const pct = ratio === undefined ? undefined : Math.round(ratio * 100);
    return (
        <div className="flex items-center gap-2 border-t px-3 py-2">
            <span className="w-16 shrink-0 truncate text-xs font-medium" title={session.name}>
                {session.name}
            </span>
            <Progress
                className="flex-1"
                value={pct === undefined ? null : Math.min(100, pct)}
                {...(ratio === undefined ? {} : { tone: toneOf(ratio) })}
                title={windowTokens === undefined ? '窗口未知' : `${fmt(used)} / ${fmt(windowTokens)} tok`}
                aria-label={`${session.name} 的上下文占用`}
            />
            <span className="w-10 shrink-0 text-right text-xs tabular-nums text-muted-foreground">
                {pct === undefined ? '—' : `${pct}%`}
            </span>
            <Button
                variant="outline"
                size="xs"
                onClick={onCompact}
                disabled={busy}
                title="发压缩指令叫醒 bot（它自己读历史写检查点并落盘）"
                className="shrink-0 gap-1"
            >
                <Scissors className="size-3" />
                {busy ? '已发出' : '压缩'}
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
    /** 压缩用：保留最近几轮（0 = 压到头）。滑块默认取服务端预算 */
    const [keepTurns, setKeepTurns] = React.useState<number | null>(null);
    /** 「摘要」开关：关 = 不生成摘要（省总结那次 LLM 调用），指令改让 bot 自查日志 */
    const [summarize, setSummarize] = React.useState(true);
    const [estimate, setEstimate] = React.useState<CompactEstimate | null>(null);
    const serverBudget = sessions[0]?.stats.budget;
    const keep = keepTurns ?? serverBudget?.keepTurns ?? 2;

    // 会话总轮数（滑条上限）：按房间条目里出现过的 turnId 去重 —— 压缩只动「较老的历史」，
    // 保留到「全部轮次」就等于压不到东西，所以上限就是总轮数本身。
    const conversation = conversationOf(room.id);
    const conv = React.useSyncExternalStore(conversation.subscribe, conversation.get, conversation.get);
    const turnCount = React.useMemo(() => new Set(conv.items.map((item) => item.turnId)).size, [conv.items]);
    const maxKeep = Math.max(10, turnCount);

    // 模型真源 = 人设（角色）：上下文窗口按该类型 primary 角色的模型算
    const roles = useBotProfiles();
    const roleModelKey = roles.find((item) => item.type === room.type)?.modelKey ?? '';
    const windowTokens = contextWindowOf(providers, roleModelKey);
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
        setBusy(botId);
        setNote(null);
        const outcome = await actions.compactSession(room.id, botId, { keepTurns: keep, summarize });
        setBusy(null);
        if (outcome === null) setNote('压缩没发出去（后端未响应）');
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
                        title="查看每个 bot 的上下文占用，手动压缩"
                        className="gap-1 text-muted-foreground"
                    />
                }
            >
                <Gauge className="size-3" />
                上下文 {fmt(used)}
                {windowTokens !== undefined && <span className="opacity-60">/ {fmt(windowTokens)}</span>}
                {ratio !== undefined && <span className="opacity-60">({Math.round(ratio * 100)}%)</span>}
            </PopoverTrigger>

            {/* 底栏在屏幕底部：默认向上弹（side=up），侧栏里那种向下 */}
            <PopoverContent side={side === 'up' ? 'top' : 'bottom'} align="start" className="w-[340px] p-0">
                <div className="flex items-center gap-2 px-3 py-2">
                    <span className="text-xs font-medium">上下文</span>
                    <span className="text-xs text-muted-foreground">
                        {windowTokens === undefined ? '窗口未知' : `窗口 ${fmt(windowTokens)} tok`}
                    </span>
                    <Button
                        variant="outline"
                        size="xs"
                        onClick={compressAll}
                        disabled={busy !== null || sessions.length === 0}
                        className="ml-auto"
                    >
                        全部压缩
                    </Button>
                </div>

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
                        {turnCount > 0 && <span className="opacity-60"> / 共 {turnCount}</span>}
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
                    <div
                        className="border-t px-3 py-1.5 text-xs tabular-nums text-muted-foreground"
                        title={estimateTitle(estimate, summarize)}
                    >
                        {estimateLine(estimate, summarize)}
                    </div>
                )}

                {sessions.length === 0 ? (
                    <p className="border-t px-3 py-3 text-xs text-muted-foreground">还没有会话（发一条消息再回来看）</p>
                ) : (
                    sessions.map((session) => (
                        <Row
                            key={session.botId}
                            session={session}
                            windowTokens={windowTokens}
                            busy={busy === session.botId}
                            onCompact={() => void compress(session.botId)}
                        />
                    ))
                )}

                {note !== null && <p className="border-t px-3 py-2 text-xs text-muted-foreground">{note}</p>}
            </PopoverContent>
        </Popover>
    );
}
