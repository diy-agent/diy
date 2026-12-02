// ContextPanel —— 每个 bot 的**窗口占用** + 手动压缩入口。
//
// 位置：2026-11-24 起在**输入框底栏**（`ComposerBar`，与模型 / 作业同一行）——
// 用户要的是其他 agent 那种形状：上下文、模型、作业都在输入框大框的最底下一行。
// 因此 chip 的弹层默认**向上**开（`side="up"`）：底栏在屏幕底部，向下开没有位置。
//
// 2026-12-01 重做（用户口径：「去掉垃圾文字，只展示关键数据为图示形式」）：
//   旧版每行堆了策略名 / 压过几次 / 折叠条数 / 上次时间 / 摘要字数 —— 信息很多，可
//   「窗口用满多少」这个唯一要判断的事反而要读数字才知道。现在每行只有：
//   名字 + **窗口占用条** + 百分比 + 压缩按钮；数字进 tooltip，摘要正文去时间线的
//   压缩结论卡里看（那才是它真实发生的位置，面板不再重复一份）。
//   「保留最近几轮」的取值范围很小（0~10），裸数字输入换成**拖拉条**：拖动比输入直，
//   也不会输成负值 / 空串。

import { Gauge, Scissors } from 'lucide-react';
import * as React from 'react';

import type { Room, SessionInfo } from '@diy-agent/chat-core';

import { Button, Popover, PopoverContent, PopoverTrigger, Progress, Slider } from '@diy-agent/ui-shadcn';

import { contextWindowOf } from '../models';
import { actions, useBotProfiles, useProviders, useStore } from '../store';
import { PendingTable } from './PendingTable';

function fmt(value: number): string {
    return value >= 1000 ? `${(value / 1000).toFixed(1)}k` : String(value);
}

/** 占用比例 → 三档色（DESIGN §1 的状态色：常规 / 接近阈值 / 超限） */
function toneOf(ratio: number): 'primary' | 'amber' | 'destructive' {
    if (ratio >= 0.95) return 'destructive';
    if (ratio >= 0.8) return 'amber';
    return 'primary';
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
    const [showPending, setShowPending] = React.useState(false);
    const [busy, setBusy] = React.useState<string | null>(null);
    const [note, setNote] = React.useState<string | null>(null);
    /** 压缩用：保留最近几轮（0 = 压到头）。滑块默认取服务端预算 */
    const [keepTurns, setKeepTurns] = React.useState<number | null>(null);
    const serverBudget = sessions[0]?.stats.budget;
    const keep = keepTurns ?? serverBudget?.keepTurns ?? 2;

    // 模型真源 = 人设（角色）：上下文窗口按该类型 primary 角色的模型算
    const roles = useBotProfiles();
    const roleModelKey = roles.find((item) => item.type === room.type)?.modelKey ?? '';
    const windowTokens = contextWindowOf(providers, roleModelKey);
    const used = sessions.reduce((sum, session) => sum + session.stats.tokens, 0);
    const ratio = windowTokens === undefined || windowTokens === 0 ? undefined : used / windowTokens;

    // 打开面板时拉一次，**只在展开时**定时刷（关着不轮询）：以前 4s 一次在面板关着也照跑，
    // 每次刷新都会 emit 整壳快照 ⇒ 所有订阅 shell 的地方跟着重渲（「聊天性能」那批问题的源头之一）。
    React.useEffect(() => {
        actions.refreshSessions(room.id);
        if (!open) return;
        const timer = setInterval(() => actions.refreshSessions(room.id), 4000);
        return () => clearInterval(timer);
    }, [room.id, open]);

    /**
     * 发起压缩是**受理即返**：这一下只负责把「要开始压缩了」的消息发出去、叫醒 bot，
     * 不跑任何压缩代码。进展看会话里的消息（能点开看指令原文）与压缩结论卡。
     * RPC 只剩一个用处：报发送失败。
     */
    const compress = async (botId: string) => {
        setBusy(botId);
        setNote(null);
        const outcome = await actions.compactSession(room.id, botId, { keepTurns: keep });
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
                    <span className="shrink-0 text-xs whitespace-nowrap text-muted-foreground">
                        保留 {keep} 轮
                    </span>
                    <Slider
                        min={0}
                        max={10}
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

                {/*
                  诊断面：默认折叠 —— 「一眼答出卡在哪」，不是日常信息（计划 5.3）。
                  用按钮而不是 <details>：details 折叠时**内容仍然挂载**，那份订阅会继续
                  每次 state 变化重渲（正是这个任务要治的病）。按钮控制才会真的卸载。
                */}
                <Button
                    variant="ghost"
                    size="xs"
                    onClick={() => setShowPending((value) => !value)}
                    className="w-full justify-start gap-1 border-t px-3 text-muted-foreground"
                >
                    {showPending ? '▾' : '▸'} 进展（谁卡在哪）
                </Button>
                {showPending && <PendingTable roomId={room.id} />}

                {note !== null && <p className="border-t px-3 py-2 text-xs text-muted-foreground">{note}</p>}
            </PopoverContent>
        </Popover>
    );
}
