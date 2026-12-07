// stall-retry.test.ts —— 首包停摆的自愈路径（2026-11-29 实测定下的口径）。
//
// 现场：`idleMs=120s` 被用在了首包上（opencode-go 实测 ttfb 96.5s / 120.3s，就是被它掐掉的），
// 而首包超时那一刻模型**一个字都没发出去** —— 这种失败重发一次就好，不该整轮作废。
// 这里锁四条：
//   · `phase='first'` 且没交过东西 ⇒ 退避后重发，用户看不到失败（重试是过程，只留档）；
//   · `phase='stream'`/`tool'`（已经吐过字 / 工具在跑） ⇒ **不重试**，照旧判死（重试会重复输出）；
//   · 首包超时但这一次尝试已经交过东西（多步轮次的第 N 步） ⇒ **不重试**（重发会出现两遍话）；
//   · 重试用尽 ⇒ 只报一次结论，不会无限转。

import { describe, expect, it } from 'vitest';

import type { RunOptions } from '../src/agent';
import { BotSession, type SessionDeps, type SessionEvent, type Turn } from '../src/session';
import type { AgentEvent, Bot, Item } from '../src/types';

const BOT: Bot = { id: 'bot:a', name: 'diy', color: '#111', persona: '', homeRoomId: 'room:1', modelKey: 'm' };

/** agent 层 `stallMessage()` 的产物（session 只读这条人话，不重算） */
const STALL = '上游停摆：请求发出后一直没有收到任何数据（已等 300s），本轮已中止 —— 这是超时判定，不是你的操作问题；重发一次即可，反复出现请换模型或检查网关。';

interface Stall {
    phase: 'first' | 'stream' | 'tool';
    waitedMs: number;
    toolName?: string;
    /** 覆盖「本次调用吐没吐过字」的默认推导（默认：first → false，其余 → true） */
    emittedInCall?: boolean;
}

interface Harness {
    session: BotSession;
    runs: RunOptions['messages'][];
    items: Item[];
    events: SessionEvent[];
}

/** 传输失败（请求没送达）：agent 层认出 `EPIPE` / `ECONNRESET` 时带 `transport: true` */
const TRANSPORT = '请求没能送达（连接被对端关掉了）。会重发一次；反复出现请检查网络或换模型。';

/** 剧本一格：要么是停摆（带时段），要么是传输失败 */
type Beat = Stall | { transport: true };

/**
 * 前 `beats.length` 次开跑按给定剧本吐 `run.failed`，之后正常收尾。
 *
 * `beforeStall` 用来模拟「这一次尝试已经交过东西」（多步轮次的第 N 步才失败）。
 */
function makeSession(beats: Beat[], opts: { beforeStall?: 'text' | 'tool' } = {}): Harness {
    const runs: RunOptions['messages'][] = [];
    const items: Item[] = [];
    const events: SessionEvent[] = [];
    let turn = 0;

    const run = async function* (input: RunOptions): AsyncIterable<AgentEvent> {
        const turnId = input.turnId ?? 'turn';
        runs.push(input.messages);
        yield { seq: 1, type: 'run.started', turnId, messageId: `msg-${runs.length}` };
        const beat = beats[runs.length - 1];
        if (beat !== undefined) {
            if (opts.beforeStall === 'text') {
                yield { seq: 1, type: 'text.delta', messageId: `msg-${runs.length}`, delta: '先说一句' };
            }
            if (opts.beforeStall === 'tool') {
                yield { seq: 1, type: 'tool.started', turnId, toolCallId: 'c1', name: 'echo', args: {} };
            }
            yield 'transport' in beat
                ? { seq: 2, type: 'run.failed', turnId, message: TRANSPORT, transport: true as const }
                : {
                      seq: 2,
                      type: 'run.failed',
                      turnId,
                      message: STALL,
                      // 「本次调用吐没吐过字」：流中/工具时段必然是吐过的；首包时段看有没有先说过话
                      stall: {
                          ...beat,
                          emittedInCall:
                              beat.emittedInCall ?? (beat.phase !== 'first' || opts.beforeStall !== undefined),
                      },
                  };
            return;
        }
        yield { seq: 2, type: 'text.delta', messageId: `msg-${runs.length}`, delta: `reply-${runs.length}` };
        input.onStepTranscript?.([{ role: 'assistant', content: [{ type: 'text', text: `reply-${runs.length}` }] }]);
        yield {
            seq: 3,
            type: 'run.finished',
            turnId,
            finishReason: 'stop',
            steps: 1,
            maxOutputTokens: input.maxOutputTokens ?? 0,
        };
        yield { seq: 4, type: 'run.completed', turnId };
    } as (input: RunOptions) => AsyncIterable<AgentEvent>;

    const deps: SessionDeps = {
        bot: BOT,
        modelKey: 'm',
        windowTokens: 1_000_000,
        allocateTurn: (): Turn => ({ turn: ++turn, turnId: `turn-${turn}` }),
        // 测试不等退避：等的是「别连打网关」，跟判据无关
        stallRetryBackoffMs: 0,
        run,
    };
    const session = new BotSession(deps);
    session.subscribe((event) => {
        events.push(event);
        if (event.type === 'item') items.push(event.item);
    });
    return { session, runs, items, events };
}

/** 条目里带的机器可读 kind（`stall-retry` / `stalled` / `context-overflow` …），没带就是 undefined */
function noticeKind(item: Item): string | undefined {
    return (item as { data?: { kind?: string } }).data?.kind;
}

describe('首包停摆自愈', () => {
    it('首包超时且没交过东西 ⇒ 重发一次即成功，用户看不到失败', async () => {
        const h = makeSession([{ phase: 'first', waitedMs: 300_000 }]);
        await h.session.post({ messageId: 'm1', text: '继续干活' });

        expect(h.runs).toHaveLength(2);
        // 没有任何产出被播出去过 ⇒ 重试的 prompt 里不该有「上一把的半句话」
        expect(JSON.stringify(h.runs[1])).not.toContain('先说一句');
        // 失败条目不进时间线；重试本身是**过程**（scope:trace），也不该落成房间条目
        expect(h.items.some((item) => item.type === 'error')).toBe(false);
        expect(h.items.some((item) => noticeKind(item) === 'stall-retry')).toBe(false);
        const end = h.events.find((event) => event.type === 'turn.end');
        expect(end !== undefined && end.type === 'turn.end' && end.result.failed).toBe(false);
    });

    it('流中/工具停摆 ⇒ 不重试（重试会重复输出、重复副作用）', async () => {
        for (const phase of ['stream', 'tool'] as const) {
            const h = makeSession([{ phase, waitedMs: 60_000, ...(phase === 'tool' ? { toolName: 'bash' } : {}) }]);
            await h.session.post({ messageId: 'm1', text: '继续干活' });

            expect(h.runs, `phase=${phase}`).toHaveLength(1);
            // 收尾是 `stalled`（看门狗的超时判定）：一条 notice 说「失联了」，没有重试通知
            expect(h.items.some((item) => noticeKind(item) === 'stalled'), `phase=${phase}`).toBe(true);
            expect(h.items.some((item) => noticeKind(item) === 'stall-retry'), `phase=${phase}`).toBe(false);
        }
    });

    it('首包超时但这一次已经交过东西（多步轮次第 N 步）⇒ 不重试', async () => {
        const h = makeSession([{ phase: 'first', waitedMs: 300_000 }], { beforeStall: 'text' });
        await h.session.post({ messageId: 'm1', text: '继续干活' });

        // 已经吐过字还重发，时间线上会出现同一段话两遍 —— 宁可按停摆收尾
        expect(h.runs).toHaveLength(1);
        expect(h.items.some((item) => noticeKind(item) === 'stall-retry')).toBe(false);
        expect(h.items.some((item) => noticeKind(item) === 'stalled')).toBe(true);
    });

    it('首包一直超时 ⇒ 用满重试预算就停手（5 次，2026-12-06 统一预算）', async () => {
        // 每跑一次都停摆：1 次首跑 + 5 次重试 = 6 次，然后就停手
        const h = makeSession(
            Array.from({ length: 6 }, () => ({ phase: 'first' as const, waitedMs: 300_000 })),
        );
        await h.session.post({ messageId: 'm1', text: '继续干活' });

        expect(h.runs).toHaveLength(6);
        // 两次重试只留档（journal 的 step），不落房间条目；最后一次落成 `stalled` 的结论
        expect(h.items.filter((item) => noticeKind(item) === 'stall-retry')).toHaveLength(0);
        const stalled = h.items.filter((item) => noticeKind(item) === 'stalled');
        expect(stalled).toHaveLength(1);
        expect(JSON.stringify(stalled[0])).toContain('失联');
    });
});

describe('流中停摆但本次调用没吐字 ⇒ 也可以重试（B 档）', () => {
    it('phase=stream 且 emittedInCall=false ⇒ 重试一次就过', async () => {
        // 现实里这来自「第 2 步排队」被 old 判据记成流中静默；修好相位后它多半是 first，
        // 但这条兜底仍然要成立：只要本次调用一个 token 都没产出，重发就是安全的。
        const h = makeSession([{ phase: 'stream', waitedMs: 60_000, emittedInCall: false }]);
        await h.session.post({ messageId: 'm1', text: '干活' });

        expect(h.runs).toHaveLength(2);
        expect(h.items.some((item) => noticeKind(item) === 'stall-retry')).toBe(false);
    });
});

describe('传输失败自愈（EPIPE / ECONNRESET）', () => {
    it('请求没送达且没交过东西 ⇒ 重发一次即成功，时间线上不留「重试」条目', async () => {
        const h = makeSession([{ transport: true }]);
        await h.session.post({ messageId: 'm1', text: '继续干活' });

        expect(h.runs).toHaveLength(2);
        // 失败条目**不进时间线**：整轮是成功的
        expect(h.items.some((item) => item.type === 'error')).toBe(false);
        // 重试是过程（trace）：只留档，不落房间条目
        expect(h.items.filter((item) => noticeKind(item) === 'retry')).toHaveLength(0);
        const end = h.events.find((event) => event.type === 'turn.end');
        expect(end !== undefined && end.type === 'turn.end' && end.result.failed).toBe(false);
    });

    it('已经吐过字才撞上传输失败 ⇒ 不重试（重发会出现两遍话）', async () => {
        const h = makeSession([{ transport: true }], { beforeStall: 'text' });
        await h.session.post({ messageId: 'm1', text: '继续干活' });

        expect(h.runs).toHaveLength(1);
        expect(h.items.some((item) => noticeKind(item) === 'retry')).toBe(false);
        expect(h.items.some((item) => item.type === 'error')).toBe(true);
    });

    it('一直送达不了 ⇒ 用满重试预算就停手，最后只报一条结论', async () => {
        const h = makeSession(Array.from({ length: 6 }, () => ({ transport: true }) as const).map((b) => ({ ...b })));
        await h.session.post({ messageId: 'm1', text: '继续干活' });

        // 1 次首跑 + 5 次重试（与 stall 共用同一套预算，见 retry-policy.ts）
        expect(h.runs).toHaveLength(6);
        // 两次重试只留档（journal step）；房间里只出现最后那条失败结论
        expect(h.items.filter((item) => noticeKind(item) === 'retry')).toHaveLength(0);
        // 最后一次失败如实报出来（带改过的中文话术，不再直接刷英文原句）
        const errors = h.items.filter((item) => item.type === 'error');
        expect(errors).toHaveLength(1);
        expect(JSON.stringify(errors[0])).toContain('没能送达');
    });
});

describe('多步轮次里后一步撞上网络错（2026-12-07 实测复现）', () => {
    /**
     * 现场（生产日志 turn-mxbmbfye / turn-mxc05eaa，`log/app/2026-12-06.log`）：
     * 一轮多步跑了几十秒，中间若干步正常出字 + 调工具，第 N 步才 `connect ECONNRESET`。
     * 期望：这一步**没交过东西**（这次调用零 token），重发是安全的。
     *
     * 这里用两个 run 调用模拟同一条 run 连续两次模型调用：
     * 第 1 次正常出字（step 1），第 2 次撞上传输失败（step 2）。
     * 注意 Session 的 `attemptEmitted` 是**每轮只初始化一次**的（session.ts:1165 在 while 外），
     * 所以第 1 次出的字会把第 2 次的「可以重发」判死 —— 这条用例要证明的正是这个。
     */
    it('前面步骤出过字、后一步才断网 ⇒ 应当重发这一步（当前实现不重发）', async () => {
        const h = makeSessionTwoCalls();
        await h.session.post({ messageId: 'm1', text: '干活' });

        // 断网那一次调用一个字都没出（per-call），重发是安全的 ⇒ 应该有第 2 次尝试
        expect(h.runs).toHaveLength(2);
        expect(h.items.some((item) => item.type === 'error')).toBe(false);
    });

    /**
     * **同一个 run 里跑多步**（这才是真实形状：一轮内 step1 出字 → step2 断网）。
     *
     * 关键：`attemptEmitted` 是 session 按**一整个 run** 算的（run 里所有 step 的产出都算），
     * 所以 step1 出的字会把它置 true，到 step2 断网时那只标志早就不干净了 ——
     * 真正决定「重发安不安全」的是**这一次模型调用**有没有产出（`emittedInCall`）。
     */
    function makeSessionTwoCalls(): Harness {
        const runs: RunOptions['messages'][] = [];
        const items: Item[] = [];
        const events: SessionEvent[] = [];
        let turn = 0;

        const run = async function* (input: RunOptions): AsyncIterable<AgentEvent> {
            const turnId = input.turnId ?? 'turn';
            runs.push(input.messages);
            const first = runs.length === 1;
            yield { seq: 1, type: 'run.started', turnId, messageId: `msg-${runs.length}` };
            if (first) {
                // step 1：正常出字（同一个 run 内，这会把整轮的 attemptEmitted 置 true）
                yield { seq: 2, type: 'step.started', turnId, stepNumber: 1 };
                yield { seq: 3, type: 'text.delta', messageId: 'msg-1', delta: '我来看一下。' };
                yield { seq: 4, type: 'tool.started', turnId, toolCallId: 'c1', name: 'bash', args: {} };
                // step 2：一个字没出就断网（等价于 connect ECONNRESET）
                yield { seq: 5, type: 'step.started', turnId, stepNumber: 2 };
                yield {
                    seq: 6,
                    type: 'run.failed',
                    turnId,
                    message: TRANSPORT,
                    transport: true as const,
                    // 真实路径下 agent.ts 一定会带 facts（`errorFactsOf` 把 ECONNRESET 认成
                    // `network/ECONNRESET` + retryable:true）；漏了它就会走 legacy 分支。
                    facts: { code: 'network/ECONNRESET', origin: 'network', retryable: true, raw: 'connect ECONNRESET' },
                    // agent.ts 在 onLanguageModelCallStart 重置、出错时带上来的 per-call 事实
                    emittedInCall: false,
                };
                return;
            }
            // 重发那次 run：一次调用就把活干完
            yield { seq: 2, type: 'step.started', turnId, stepNumber: 2 };
            yield { seq: 3, type: 'text.delta', messageId: 'msg-2', delta: '好了。' };
            yield { seq: 4, type: 'run.finished', turnId, finishReason: 'stop', steps: 2, maxOutputTokens: 1000 };
            yield { seq: 5, type: 'run.completed', turnId };
        } as (input: RunOptions) => AsyncIterable<AgentEvent>;

        const session = new BotSession({
            bot: BOT,
            modelKey: 'm',
            windowTokens: 1_000_000,
            allocateTurn: (): Turn => ({ turn: ++turn, turnId: `turn-${turn}` }),
            stallRetryBackoffMs: 0,
            run,
        } satisfies SessionDeps);
        session.subscribe((event) => {
            events.push(event);
            if (event.type === 'item') items.push(event.item);
        });
        return { session, runs, items, events };
    }
});

describe('两档停摆必须在文案上分得开（2026-12-07）', () => {
    /**
     * 现场触发：用户看到「等模型回话 60s 没进展，已中止」，问「这个好像也没有自动重试」。
     *
     * 60s 只可能是 `stream` 档（首包是 300s）⇒ 那一次调用**已经吐过字** ⇒ 不自动重试是对的。
     * 但旧的文案两档都写「说「继续」重试」，界面上完全没法判断「这次为什么没自动重试」。
     */
    it('首包没来（零产出）⇒ 说「会自动重发」', async () => {
        const h = makeSession(
            Array.from({ length: 6 }, () => ({ phase: 'first' as const, waitedMs: 300_000 })),
        );
        await h.session.post({ messageId: 'm1', text: '干活' });

        const stalled = h.items.filter((item) => noticeKind(item) === 'stalled');
        expect(stalled).toHaveLength(1);
        const text = JSON.stringify(stalled[0]);
        expect(text).toContain('首包');
        expect(text).toContain('会自动重发');
    });

    it('吐过字后哑了 ⇒ 明说「不自动重试」以及为什么', async () => {
        const h = makeSession([{ phase: 'stream', waitedMs: 60_000 }]);
        await h.session.post({ messageId: 'm1', text: '干活' });

        const stalled = h.items.filter((item) => noticeKind(item) === 'stalled');
        expect(stalled).toHaveLength(1);
        const text = JSON.stringify(stalled[0]);
        // 必须说清「已经出过内容」+「所以不自动重试」—— 这两件事才能让人不再怀疑是 bug
        expect(text).toContain('已经出过内容');
        expect(text).toContain('不自动重试');
        // 而且不能反过来承诺「会自动重发」
        expect(text).not.toContain('会自动重发');
    });
});
