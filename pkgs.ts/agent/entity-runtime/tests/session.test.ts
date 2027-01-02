// session.test.ts —— TurnEngine 的投递语义 + 上下文归属（ingest / compact）。
//
// 用假 run 代替真模型：这里要锁的是"什么时候开新 turn、什么时候插进当前 turn、
// 谁能看见谁的内容、压缩只影响谁"，而不是 SDK 内部怎么把消息拼进 prompt。

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { RunOptions } from '@diy-agent/agent';
import { createSummaryCompactor, simpleCompactor, type Compactor } from '@diy-agent/agent';
import type { TimelineEntry } from '@diy-agent/agent/timeline-log';
import {
    BASE_BACKOFF_MS,
    DEFAULT_MAX_STEPS,
    MAX_RETRIES,
    TurnEngine,
    type SessionDeps,
    type SessionEvent,
    type Turn,
} from '@diy-agent/agent';
import type { AgentEvent, Bot, Item, StallPhase, TurnEndReason } from '@diy-agent/agent';
import { DEFAULT_COMPACT_SETTINGS } from '@diy-agent/compaction';

/** 20k 窗口下把触发线调回 4k（旧口径：0.2×W）—— 这几条种子约 4.4k token */
const SMALL_CEILING = (): import('@diy-agent/compaction').CompactSettings => ({
    ...DEFAULT_COMPACT_SETTINGS,
    ceilingRatio: 0.2,
});

import { useModelHome, type ModelHome } from './support/model-home';
import { testPricing, testProviderStrategies } from './support/inject';

/*
 * 模型目录必须隔离（2026-12-09 修）。
 *
 * 这些用例原先假设「测试机没有 model.yaml，所以回退结果一定是空串」。但**开发机有**
 * （本进程的 env 里 `DIY_MODEL_CONFIG=~/.diy/model.yaml` 是 diy 启动时写进环境的），
 * 于是 `effectiveModelKeyOf('')` 回退到了真实的默认模型 —— 同一份代码在 CI 上绿、
 * 在开发机上红，而红的那个其实**是正确行为**。
 *
 * 给一份**没有 `defaultModel`** 的临时目录，把「回退之后是什么」钉死成确定值。
 * 这比 `env -u DIY_MODEL_CONFIG` 好：那只是把不确定性藏起来，换台机器照样会红。
 */
let modelHome: ModelHome;
beforeAll(() => {
    modelHome = useModelHome({ modelYaml: 'customProviders: {}\n' });
});
afterAll(() => modelHome.restore());

const BOT_A: Bot = { id: 'chat:1', name: 'diy', color: '#111', persona: '', homeChatId: 'chat:1', modelKey: 'm' };
const BOT_B: Bot = { id: 'bot:b', name: 'notes', color: '#222', persona: '', homeChatId: 'chat:1', modelKey: 'm' };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface Harness {
    session: TurnEngine;
    runs: string[];
    items: Item[];
    deliveries: string[];
    /** 每次开跑时真正喂给模型的上下文 */
    seen: RunOptions['messages'][];
    /** 每次开跑时实际发出的输出上限（输出预算用例） */
    budgets: number[];
    ends: Array<{
        turn: number;
        turnId: string;
        text: string;
        failed: boolean;
        endReason: TurnEndReason;
        /** 实际生效的模型（界面「这条回复是哪个模型跑的」就靠它） */
        modelKey?: string;
    }>;
    events: SessionEvent[];
}

function makeSession(
    options: {
        bot?: Bot;
        hangOnAbort?: boolean;
        /**
         * 模拟 agent 层的 StallWatchdog：到点吐一条带 `stall` 的 `run.failed`。
         *
         * **session 自己不再杀**（2026-11-25：中止权归 agent 层），所以想要 "卡死" 场景
         * 就必须把这个事实喂进来 —— 否则就是 hangOnAbort 到天荒地老。
         */
        stall?: { afterMs: number; phase: StallPhase; waitedMs: number };
        /**
         * 第一轮卡在这里（测试用来把这一轮挖着：期间再排进来的队列项才能攒成一批）。
         * 单位 = 解门 Promise；缺省不卡。
         */
        holdFirstTurn?: Promise<void>;
        /** 第一次开跑就失败（`run.failed` 的原文），用来锁「同一句话不出现两次」 */
        fail?: string;
        seed?: SessionDeps['seed'];
        budget?: SessionDeps['budget'];
        compactor?: Compactor;
        /** 卡死看门狗：测试把它调成几十毫秒（默认 60s / 120s） */
        progressPolicy?: SessionDeps['progressPolicy'];
        progressTickMs?: SessionDeps['progressTickMs'];
        maxSteps?: number;
        maxRetries?: number;
        stallRetryBackoffMs?: number;
        /** 增量日志（记录调用；不落盘） */
        journal?: SessionDeps['journal'];
        /**
         * 覆盖 session 的 modelKey（缺省 `'m'`）。
         *
         * 空串有意义：它表示「这个房间没单独选模型」—— 实际在跑的是数据根的 defaultModel，
         * 而 `turn.end` 必须记**回退之后**那个（2026-12-05 实测：直接记 this.modelKey 会整列空）。
         */
        modelKey?: string;
        /** 模型窗口（token）：不注入时 modelKey 'm' 查不到目录 ⇒ 自动压缩不触发 */
        windowTokens?: number;
        /** 压缩配置（Work #334 比例一对；测「轮首水位压」时把 ceilingRatio 调小） */
        compactSettings?: () => import('@diy-agent/compaction').CompactSettings;
        /**
         * 假 run 回传的用量。`total` = 整轮各步之和（计费口径），`context` = 最后一步
         * （压缩水位）。两者分开注入，才能锁住 session 用的是哪一个。
         */
        usage?: {
            total: { inputTokens: number; outputTokens: number };
            context: { inputTokens: number; outputTokens: number };
        };
    } = {},
): Harness {
    const bot = options.bot ?? BOT_A;
    const runs: string[] = [];
    const items: Item[] = [];
    const deliveries: string[] = [];
    const seen: RunOptions['messages'][] = [];
    /** 每次 run 实际拿到的输出上限（输出预算相关用例用） */
    const budgets: number[] = [];
    const ends: Harness['ends'] = [];
    const events: SessionEvent[] = [];
    let turn = 0;

    const run = async function* (input: RunOptions): AsyncIterable<AgentEvent> {
        const turnId = input.turnId ?? 'turn';
        runs.push(turnId);
        seen.push(input.messages);
        budgets.push(input.maxOutputTokens ?? 0);
        yield { seq: 1, type: 'run.started', turnId, messageId: `msg-${runs.length}` };
        if (options.holdFirstTurn !== undefined && runs.length === 1) await options.holdFirstTurn;
        await sleep(5);
        if (options.fail !== undefined && runs.length === 1) {
            yield { seq: 2, type: 'run.failed', turnId, message: options.fail };
            return;
        }
        if (options.stall !== undefined && runs.length === 1) {
            const stall = options.stall;
            await sleep(stall.afterMs);
            yield {
                seq: 2,
                type: 'run.failed',
                turnId,
                message: '上游停摆：上游一直没有新的数据，本轮已中止',
                stall: { phase: stall.phase, waitedMs: stall.waitedMs },
            };
            return;
        }
        if (options.hangOnAbort === true && runs.length === 1) {
            while (!input.signal.aborted) await sleep(2);
            yield { seq: 2, type: 'run.failed', turnId, message: 'aborted' };
            return;
        }
        yield { seq: 2, type: 'text.delta', messageId: `msg-${runs.length}`, delta: `reply-${runs.length}` };
        // 模拟 SDK：模型产出（assistant）回传给 session 记账
        input.onStepTranscript?.([{ role: 'assistant', content: [{ type: 'text', text: `reply-${runs.length}` }] }]);
        if (options.usage !== undefined) {
            input.onUsage?.(options.usage.total);
            input.onContextUsage?.(options.usage.context);
        }
        // 收尾事实：与真 agent 对齐（不给的话这一轮会被判成 unknown / no-finish）
        yield {
            seq: 3,
            type: 'run.finished',
            turnId,
            finishReason: 'stop',
            steps: 1,
            maxOutputTokens: input.maxOutputTokens ?? 0,
        };
        yield { seq: 4, type: 'message.completed', messageId: `msg-${runs.length}` };
        yield { seq: 5, type: 'run.completed', turnId };
    } as (input: RunOptions) => AsyncIterable<AgentEvent>;

    const session = new TurnEngine({
        pricing: testPricing,
        providerStrategies: testProviderStrategies,
        bot,
        modelKey: options.modelKey ?? 'm',
        seed: options.seed,
        budget: options.budget,
        compactor: options.compactor,
        ...(options.journal === undefined ? {} : { journal: options.journal }),
        ...(options.windowTokens === undefined ? {} : { windowTokens: options.windowTokens }),
        ...(options.compactSettings === undefined ? {} : { compactSettings: options.compactSettings }),
        allocateTurn: (): Turn => ({ turn: ++turn, turnId: `turn-${turn}` }),
        progressPolicy: options.progressPolicy,
        progressTickMs: options.progressTickMs,
        maxSteps: options.maxSteps ?? DEFAULT_MAX_STEPS,
        maxRetries: options.maxRetries ?? MAX_RETRIES,
        stallRetryBackoffMs: options.stallRetryBackoffMs ?? BASE_BACKOFF_MS,
        run,
    });
    session.subscribe((event) => {
        events.push(event);
        if (event.type === 'item') items.push(event.item);
        if (event.type === 'delivery') deliveries.push(`${event.messageId}:${event.state}`);
        if (event.type === 'turn.end') ends.push(event.result);
    });

    return { session, runs, items, deliveries, seen, budgets, ends, events };
}

/** 一份“确实能压出东西”的种子：早期一轮里有工具调用 + 大输出，压缩时会被拓掉 */
const compressibleSeed = () => ({
    entries: [
        { message: { role: 'user' as const, content: '早期WorkItem' }, origin: 'public' as const, turn: 1 },
        {
            message: {
                role: 'assistant' as const,
                content: [{ type: 'tool-call' as const, toolCallId: 't1', toolName: 'read', input: {} }],
            },
            origin: 'self' as const,
            turn: 1,
        },
        {
            message: {
                role: 'tool' as const,
                content: [
                    {
                        type: 'tool-result' as const,
                        toolCallId: 't1',
                        toolName: 'read',
                        output: { type: 'text' as const, value: '工具输出'.repeat(200) },
                    },
                ],
            },
            origin: 'self' as const,
            turn: 1,
        },
        {
            message: { role: 'assistant' as const, content: [{ type: 'text' as const, text: '结论：已修复' }] },
            origin: 'self' as const,
            turn: 1,
        },
        { message: { role: 'user' as const, content: '最新一句' }, origin: 'public' as const, turn: 2 },
    ],
});

const conclusion = (bot: Bot, seq: number, text: string): TimelineEntry => ({
    kind: 'conclusion',
    botId: bot.id,
    name: bot.name,
    color: bot.color,
    text,
    seq,
    at: 0,
});

describe('TurnEngine', () => {
    it('空闲时投一条人的话：开一轮，消息在第一 step 送达', async () => {
        const h = makeSession();
        await h.session.post({ messageId: 'm1', text: '你好' });

        expect(h.runs).toEqual(['turn-1']);
        expect(h.deliveries).toEqual(['m1:working', 'm1:delivered']);
        expect(h.items.some((item) => item.type === 'chat' && item.status === 'done')).toBe(true);
    });

    it('previewNextMessages：空闲带增量、运行中带本轮用户与已产出，结束后不重复', async () => {
        const h = makeSession();
        // 空闲（还没有 transcript）：队列里的下一条 + delta 接在末尾
        const withDelta = await h.session.previewNextMessages({ deltaText: 'vars:\n  task.state: open' });
        expect(withDelta).toEqual([{ role: 'user', content: 'vars:\n  task.state: open' }]);
        // 草稿拼在变量增量之前（跟真发时「队列里的 user 消息 + 下一步增量」顺序一致）
        const withDraft = await h.session.previewNextMessages({
            draftText: '输入框里的字',
            deltaText: 'vars:\n  task.state: open',
        });
        expect(withDraft).toEqual([
            { role: 'user', content: '输入框里的字' },
            { role: 'user', content: 'vars:\n  task.state: open' },
        ]);

        const posting = h.session.post({ messageId: 'm1', text: '问一句' });
        await sleep(1); // 本轮已开跑、模型还在等首包（run 里 sleep(5)）
        const during = await h.session.previewNextMessages();
        expect(during.map((m) => m.role)).toEqual(['user']);
        await posting;

        // 轮末收尾后 liveTurn 已清：本轮 user + assistant 各一次（不会因引用残留重复）
        const after = await h.session.previewNextMessages();
        expect(after.map((m) => m.role)).toEqual(['user', 'assistant']);
    });

    it('运行中投一个人的话：不新开 turn（插进当前步边界）', async () => {
        const h = makeSession();
        const first = h.session.post({ messageId: 'm1', text: '第一句' });
        await sleep(2);
        const second = h.session.post({ messageId: 'm2', text: '补充' });

        await Promise.all([first, second]);

        expect(h.runs).toEqual(['turn-1']);
        expect(h.deliveries).toContain('m2:working');
    });

    it('运行中投系统消息：等这一轮结束再开新一轮', async () => {
        const h = makeSession();
        const first = h.session.post({ messageId: 'm1', text: '第一句' });
        await sleep(2);
        const later = h.session.post({ messageId: 'm2', text: '下一轮说', kind: 'system' });

        await Promise.all([first, later]);

        expect(h.runs).toEqual(['turn-1', 'turn-2']);
    });

    it('pump 按预分配轮次分桶：不同 turnId 的队列项不并进同一轮（预分配的 turn 不再被吞）', async () => {
        let release!: () => void;
        const holdFirstTurn = new Promise<void>((resolve) => {
            release = resolve;
        });
        const h = makeSession({ holdFirstTurn });
        const first = h.session.post({
            messageId: 'm1',
            text: '一',
            kind: 'system',
            turn: { turn: 1, turnId: 'turn-a' },
        });
        await sleep(2);
        // 这一轮还在跑时排进来两条，各自预分配了轮次（loop 的下一轮 / 机器事件）
        const second = h.session.post({
            messageId: 'm2',
            text: '二',
            kind: 'system',
            turn: { turn: 2, turnId: 'turn-b' },
        });
        const third = h.session.post({
            messageId: 'm3',
            text: '三',
            kind: 'system',
            turn: { turn: 3, turnId: 'turn-c' },
        });
        release();
        await Promise.all([first, second, third]);

        // 三个预分配轮次各跑各的一轮（以前一把 splice 走，后两个预分配 turn 被吞掉）
        expect(h.runs).toEqual(['turn-a', 'turn-b', 'turn-c']);
    });

    it('vision 子请求的 usage 计入 turn.end（即使主 run 没有 usage）', async () => {
        const h = makeSession({ hangOnAbort: true });
        const running = h.session.post({ messageId: 'm1', text: '看下图' });
        await sleep(5);
        h.session.recordVisionUsage({ inputTokens: 100, outputTokens: 20 }, 'vision/model');
        h.session.cancel();
        await running;

        const end = h.events.find((event) => event.type === 'turn.end');
        expect(end?.type).toBe('turn.end');
        if (end?.type !== 'turn.end') return;
        expect(end.result.usage).toEqual({ inputTokens: 100, outputTokens: 20 });
    });

    it('vision 的耗时 / 收尾原因进 journal.usage（执行/debug 表的「总耗时」）', async () => {
        const calls: Array<{ kind?: string; durationMs?: number; finishReason?: string; status?: string }> = [];
        const journal = {
            load: () => undefined,
            begin: () => undefined,
            append: () => undefined,
            toolStart: () => undefined,
            commit: () => undefined,
            usage: (record: { kind?: string; durationMs?: number; finishReason?: string; status?: string }) => {
                calls.push(record);
            },
        };
        const h = makeSession({ hangOnAbort: true, journal });
        const running = h.session.post({ messageId: 'm1', text: '看下图' });
        await sleep(5);
        h.session.recordVisionUsage({ inputTokens: 100, outputTokens: 20 }, 'vision/model', {
            durationMs: 1234,
            finishReason: 'stop',
        });
        h.session.cancel();
        await running;

        const record = calls.find((item) => item.kind === 'vision');
        expect(record?.durationMs).toBe(1234);
        expect(record?.finishReason).toBe('stop');
        expect(record?.status).toBe('ok');
    });

    it('cancel：中止在跑的 turn，并丢弃排队', async () => {
        const h = makeSession({ hangOnAbort: true });
        const running = h.session.post({ messageId: 'm1', text: '会被取消' });
        await sleep(2);
        const queued = h.session.post({ messageId: 'm2', text: '排队也没了', kind: 'system' });

        h.session.cancel();

        await Promise.all([running, queued]);
        expect(h.runs).toEqual(['turn-1']);
        expect(h.deliveries).toContain('m1:delivered');
        expect(h.deliveries).not.toContain('m1:failed');
    });

    it('模型流挂死：agent 层 StallWatchdog 中止，结局是 stalled（不是 error / interrupted）', async () => {
        // 用 `stream`（已吐过字的那种）：首包停摆现在会先自愈重试，那是另一条路（见 stall-retry.test.ts）
        const h = makeSession({
            stall: { afterMs: 10, phase: 'stream', waitedMs: 60_000 },
            progressTickMs: 5,
        });
        await h.session.post({ messageId: 'm1', text: '卡住' });

        expect(h.ends).toHaveLength(1);
        expect(h.ends[0]?.endReason.type).toBe('stalled');
        // 「在等谁 / 空了多久」由杀它的那一层带上来（session 自己不知道）
        expect(h.ends[0]?.endReason.awaiting).toBe('model-stream');
        expect(h.ends[0]?.endReason.idleMs).toBe(60_000);
        const notice = h.items.find((item) => item.type === 'notice');
        expect(notice?.type === 'notice' ? notice.data.kind : undefined).toBe('stalled');
        // 机器码在文案里被翻成人话（不能把 `model-stream` 直接甩给用户）
        expect(String(notice?.type === 'notice' ? notice.data.text : '')).toContain('等模型回话时');
        // 超时不是「出错」：同一件事不能既落 error 又落 stalled notice
        expect(h.items.some((item) => item.type === 'error')).toBe(false);
    });

    it('progress 事件：报「在等谁、多久没动」，且只在事实变了时发（不是每 tick 一条）', async () => {
        const h = makeSession({
            hangOnAbort: true,
            // 首字节 15ms 就进 slow 档：这段区间里档位会变，但**永远不会 abort**（杀归 agent 层）
            progressPolicy: { firstByteWarnMs: 15 },
            progressTickMs: 5,
        });
        const running = h.session.post({ messageId: 'm1', text: '慢慢等' });
        await sleep(60);
        // 提示归提示，没人自己动手：这一轮还挂着（这才是「只说不杀」的证据）
        expect(h.ends).toHaveLength(0);
        h.session.cancel();
        await running;

        const progress = h.events.filter((event) => event.type === 'progress');
        // 12 个 tick 里只发了一两条（awaiting/alive/stage 没变就不发）
        expect(progress.length).toBeGreaterThan(0);
        expect(progress.length).toBeLessThanOrEqual(3);
        for (const event of progress) {
            if (event.type !== 'progress') continue;
            // 本轮一个字都没吐：说「等首包」（2026-12-13 起与「吐字中」分开）
            expect(event.awaiting).toBe('model-first');
            expect(event.turnId).toBe('turn-1');
            expect(event.idleMs).toBeGreaterThanOrEqual(0);
        }

        // 跨过首字节线：**档位变化不落库**（用户 2026-11-24：过程不进历史）。
        // 但「这一轮被中止」本身是**事实**，要留一条（2026-11-30：以前什么都不留，下次进来看不出发生过什么）。
        expect(progress.some((event) => event.type === 'progress' && event.stage === 'slow')).toBe(true);
        const notices = h.items.filter((item) => item.type === 'notice');
        expect(notices).toHaveLength(1);
        expect(notices[0]?.type === 'notice' ? notices[0].data.kind : undefined).toBe('interrupted');
        expect(h.ends[0]?.endReason.type).toBe('interrupted');
    });

    it('人按停仍然是 interrupted（deadline 与 human 必须分得开）', async () => {
        const h = makeSession({ hangOnAbort: true, progressTickMs: 1_000 });
        const running = h.session.post({ messageId: 'm1', text: '我会被按停' });
        await sleep(2);
        h.session.cancel();
        await running;

        expect(h.ends).toHaveLength(1);
        expect(h.ends[0]?.endReason.type).toBe('interrupted');
    });

    // 2026-11-28 改：`keepQueue` 参数已删（UI 从来没有入口传它，是死代码）。
    // 现在 cancel 的语义是「停止 + 队列里没被处理的一律标 cancelled」，不再继续跑。
    it('cancel：队列里没被处理的消息标 cancelled，不再开新的一轮', async () => {
        const h = makeSession({ hangOnAbort: true });
        const running = h.session.post({ messageId: 'm1', text: '会被取消' });
        await sleep(2);
        const a = h.session.post({ messageId: 'm2', text: '排队 A', kind: 'system' });
        const b = h.session.post({ messageId: 'm3', text: '排队 B', kind: 'system' });

        h.session.cancel();
        await Promise.all([running, a, b]);

        // 只有 m1 那一轮真的跑过：排队的两条被取消，不会自己开第二轮
        expect(h.runs.length).toBe(1);
        expect(h.deliveries).toContain('m2:cancelled');
        expect(h.deliveries).toContain('m3:cancelled');
    });

    it('自己的产出原样入账（assistant 带完整消息）', async () => {
        const h = makeSession();
        await h.session.post({ messageId: 'm1', text: '你好' });

        const own = h.session.context().filter((message) => message.role === 'assistant');
        expect(own).toHaveLength(1);
        expect(JSON.stringify(own[0])).toContain('reply-1');
    });

    it('ingest 别人的结论：只进上下文，不唤醒；自己的结论被忽略', async () => {
        const h = makeSession();
        h.session.ingest(conclusion(BOT_B, 1, 'review 过，foo.ts:42 少了锁'));
        h.session.ingest(conclusion(BOT_A, 2, '我自己的结论别重复'));

        expect(h.runs).toEqual([]);
        expect(h.session.pumping).toBe(false);

        const content = h.session
            .context()
            .map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)))
            .join('\n');
        // 结论现在是 chat 信封：发言人写在 from 里，不是糊在正文前的方括号标签
        expect(content).toContain('"from":"agent:notes"');
        expect(content).toContain('review 过，foo.ts:42 少了锁');
        expect(content).not.toContain('[notes 的结论]');
        expect(content).not.toContain('我自己的结论别重复');
    });

    it('运行中到达的公共条目排在本轮产出之后（下一轮才读到）', async () => {
        const h = makeSession({ hangOnAbort: true });
        const running = h.session.post({ messageId: 'm1', text: '正在跑' });
        await sleep(2);
        h.session.ingest(conclusion(BOT_B, 1, '跑的过程中来的结论'));
        h.session.cancel();

        await running;
        const roles = h.session.context().map((message) => `${message.role}:${JSON.stringify(message.content)}`);
        expect(roles.at(-1)).toContain('跑的过程中来的结论');
    });

    it('压缩只压自己：a 的旧历史被整段丢，b 的上下文一条不少', async () => {
        // 判据来自 @diy-agent/compaction（窗口水位 + 切点吸附 user/轮首）：
        // W=20000 ⇒ 触发线 4000 tok、保留 3200 tok。最后那条 3600 tok 吃下保留量 ⇒
        // 切点落在它（用户消息）上 ⇒ 只丢前一轮。
        const long = '工具输出'.repeat(200);
        const seed = () => ({
            entries: [
                { message: { role: 'user', content: '麻烦修改 bug 并提交' }, origin: 'public' as const, turn: 1 },
                {
                    message: {
                        role: 'assistant',
                        content: [{ type: 'tool-call', toolCallId: 't1', toolName: 'read', input: {} }],
                    },
                    origin: 'self' as const,
                    turn: 1,
                },
                {
                    message: {
                        role: 'tool',
                        content: [
                            {
                                type: 'tool-result',
                                toolCallId: 't1',
                                toolName: 'read',
                                output: { type: 'text', value: long },
                            },
                        ],
                    },
                    origin: 'self' as const,
                    turn: 1,
                },
                {
                    message: { role: 'assistant', content: [{ type: 'text', text: '结论：已修复并提交' }] },
                    origin: 'self' as const,
                    turn: 1,
                },
                {
                    message: { role: 'user', content: '人: '.concat('最新一句'.repeat(900)) },
                    origin: 'public' as const,
                    turn: 2,
                },
            ],
        });
        // 保留 1 轮：老的那轮丢、最后一轮留着（默认 keepTurns=0 是压到头，本条测「只压自己」不依赖那个）
        const a = makeSession({ seed, windowTokens: 20_000, budget: { keepTurns: 1 }, compactSettings: SMALL_CEILING });
        const b = makeSession({ bot: BOT_B, seed, windowTokens: 20_000 });

        await a.session.post({ messageId: 'm1', text: '继续' });

        const sent = a.seen[0]!;
        const text = JSON.stringify(sent);
        // 保留最近 1 轮：老的那轮丢掉，「最新一句」那一轮留着
        expect(text).not.toContain('工具输出');
        expect(text).not.toContain('tool-result');
        expect(text).not.toContain('麻烦修改 bug 并提交');
        expect(text).toContain('最新一句');

        // b 没跑过，也没被 a 的压缩影响
        expect(JSON.stringify(b.session.context())).toContain('工具输出');
    });

    it('自动压缩（轮首水位）压完：本轮请求里带自查指令，且不生成摘要（2026-12-09）', async () => {
        // 用户：「自动压缩也需要达到手工压缩的 0 轮不摘要的效果」——
        // 手动那条会发一条自查指令让 bot 拿工具找回状态；自动压缩这一轮本来就要跑，
        // 所以指令钉进 transcript（2026-12-19 起随历史保留，不再只进当轮请求）。
        const long = '工具输出'.repeat(200);
        const seed = () => ({
            entries: [
                { message: { role: 'user', content: '麻烦修改 bug 并提交' }, origin: 'public' as const, turn: 1 },
                {
                    message: { role: 'assistant', content: [{ type: 'text', text: long }] },
                    origin: 'self' as const,
                    turn: 1,
                },
                {
                    message: { role: 'user', content: '人: '.concat('最新一句'.repeat(900)) },
                    origin: 'public' as const,
                    turn: 2,
                },
            ],
        });
        const h = makeSession({ seed, windowTokens: 20_000, compactSettings: SMALL_CEILING });
        await h.session.post({ messageId: 'm1', text: '继续' });

        const text = JSON.stringify(h.seen[0]!);
        // 与手动同一份文案：压完要求按八维自查
        expect(text).toContain('压缩已完成');
        expect(text).toContain('- 目标');
        expect(text).toContain('不要调用 compress 工具');
        // 同一份文案（#348 u2）：不再分「用户点了」/「自动压了一次」的触发措辞
        expect(text).toContain('上下文已压缩');
        expect(text).not.toContain('用户点了「压缩」');
        // 且默认不摘要：压缩事件如实标 summarized=false
        expect(h.session.compactions()[0]?.summarized).toBe(false);
        // 且默认保留 0 轮：旧轮次全部折叠，不再随请求发
        expect(h.session.compactions()[0]?.budget.keepTurns).toBe(0);
        expect(text).not.toContain('麻烦修改 bug 并提交');
        // Work #350：自查指令去 digest（预取摘要）—— 不给「最近上下文」，让 bot 自己用 history.* 找回
        expect(text).not.toContain('【系统预取的最近上下文】');
        expect(text).not.toContain('最新一句');
        // 新骨架：先核对 context vars → history API 目录 → 两种情形示例 → 硬要求
        expect(text).toContain('先核对已经在上下文里的关键记忆');
        expect(text).toContain('api.history.timeline');
        expect(text).toContain('api.history.messages');
        expect(text).toContain('api.history.search');
        expect(text).toContain('两种情形示例');
        expect(text).toContain('至少用 `history.*` 核对一次');
        // 指令钉进 transcript：下一轮上下文里还在（以前只进当轮请求 → 下一轮少一条 → 前缀断、归 self）
        expect(JSON.stringify(h.session.context())).toContain('上下文已压缩');
    });

    it('多个不可控原因落盘不丢（2026-12-21 u14 审查）：重复调不重复拼', async () => {
        const h = makeSession({ seed: compressibleSeed });
        h.session.noteUncontrolledChange('help 段变了（重启重建 system）');
        h.session.noteUncontrolledChange('help 段变了（重启重建 system）');
        h.session.noteUncontrolledChange('tools-changed（改了 bash）');
        await h.session.post({ messageId: 'm1', text: '你好' });

        const reason = h.session.compactions()[0]?.reason ?? '';
        expect(reason).toContain('help 段变了');
        expect(reason).toContain('tools-changed（改了 bash）');
        expect(reason.split('help 段变了').length - 1).toBe(1);
    });

    it('只靠事件观察输出：条目 / 投递 / 回合结束，且不自己分配展示顺序', async () => {
        const h = makeSession();
        await h.session.post({ messageId: 'm1', text: '你好' });

        const kinds = new Set(h.events.map((event) => event.type));
        expect(kinds.has('item')).toBe(true);
        expect(kinds.has('delivery')).toBe(true);
        expect(kinds.has('turn.end')).toBe(true);

        // order 是房间的职责，session 不该碰
        expect(h.items.every((item) => item.order === undefined)).toBe(true);
    });

    it('一轮结束报告结论（房间层据此写公共日志）', async () => {
        const h = makeSession();
        await h.session.post({ messageId: 'm1', text: '你好' });

        // `endReason` 是这一轮**为什么**结束的收尾事实。脚本 run 现在也发 `run.finished`
        // （与真 agent 一致），所以这里是 completed + 上游原文 stop，不是"猜"出来的。
        // 没有它，「被截断」和「说完了」在数据里就没区别（见 intent.truncation.test.ts）
        // 起止时刻是本轮自己的事实（界面消息头 + 结算行都读它）：只断言它们存在且
        // 时间不倒流，不断言具体毫秒值。
        expect(h.ends).toHaveLength(1);
        const end = h.ends[0]!;
        expect(end).toMatchObject({
            turn: 1,
            turnId: 'turn-1',
            text: 'reply-1',
            failed: false,
            endReason: { type: 'completed', finishReason: 'stop', steps: 1 },
        });
        expect(end.startedAt).toBeTypeOf('number');
        expect(end.endedAt).toBeGreaterThanOrEqual(end.startedAt!);
    });

    it('运行失败只落一条错误条目（run.failed 的原文不重复）', async () => {
        // Projector 收到 `run.failed` 时会自己落一条错误条目；收尾时 `endItems('error')`
        // 若再补一条，时间线上同一句失败原文会出现两次 —— 用户看到两条一模一样的红条。
        const h = makeSession({ fail: '401 Invalid API key（检查 DEEPSEEK_API_KEY）' });
        await h.session.post({ messageId: 'm1', text: '你好' });

        const errors = h.items.filter((item) => item.type === 'error');
        expect(errors.length).toBe(1);
        // modelKey 一起带：403/401 这类失败，事后靠它判断「当时用的是哪个模型」
        expect(errors[0]?.data).toEqual({ message: '401 Invalid API key（检查 DEEPSEEK_API_KEY）', modelKey: 'm' });
        expect(h.ends[0]?.endReason.type).toBe('error');
    });

    it('压缩策略可替换：换一个 Compactor，session 一行不改', async () => {
        const calls: number[] = [];
        const custom: Compactor = {
            name: 'test-strategy',
            compact({ entries }) {
                calls.push(entries.length);
                return { entries: [...entries], folded: 0, dropped: 0, summarized: true };
            },
        };
        const h = makeSession({ compactor: custom });
        await h.session.post({ messageId: 'm1', text: '你好' });
        // 压缩默认 strategy=recall ⇒ 走内置 simpleCompactor；
        // 要验证「策略可替换」就得显式要摘要（strategy: 'summary'）
        await h.session.forceCompact({ keepTurns: 0, strategy: 'summary' });

        expect(calls.length).toBeGreaterThan(0);
        expect(h.session.stats().strategy).toBe('test-strategy');
        const event = h.session.compactions()[0]!;
        expect(event.strategy).toBe('test-strategy');
        expect(event.summarized).toBe(true);
    });

    it('手动 forceCompact：只压自己、返回事件、不触发运行', async () => {
        const seed = compressibleSeed;
        const h = makeSession({ seed });

        const event = await h.session.forceCompact({ keepTurns: 1 });

        expect(h.runs).toEqual([]);
        expect(event).not.toBeNull();
        expect(event?.dropped ?? 0).toBeGreaterThan(0);
        expect(h.session.stats().collapsed).toBe(event?.dropped);
        expect(JSON.stringify(h.session.context())).not.toContain('工具输出');
    });

    it('压缩账带上 origin / reason / source / contextId（任务 #179）', async () => {
        const recorded: Array<Record<string, unknown>> = [];
        const journal = {
            load: () => undefined,
            begin: () => undefined,
            append: () => undefined,
            toolStart: () => undefined,
            step: () => undefined,
            usage: () => undefined,
            commit: () => undefined,
            recordCompact: (detail: Record<string, unknown>) => {
                recorded.push(detail);
            },
        };
        // 自动（轮首水位）：origin=auto + reason + source（种子要真越过 20k 窗口的触发线）
        const longText = '工具输出'.repeat(200);
        const autoSeed = () => ({
            entries: [
                { message: { role: 'user', content: '麻烦修改 bug 并提交' }, origin: 'public' as const, turn: 1 },
                {
                    message: { role: 'assistant', content: [{ type: 'text' as const, text: longText }] },
                    origin: 'self' as const,
                    turn: 1,
                },
                {
                    message: { role: 'user', content: '人: '.concat('最新一句'.repeat(900)) },
                    origin: 'public' as const,
                    turn: 2,
                },
            ],
        });
        const auto = makeSession({ seed: autoSeed, windowTokens: 20_000, journal, compactSettings: SMALL_CEILING });
        await auto.session.post({ messageId: 'm1', text: '继续' });
        // 手动：origin=manual（不给 reason / source）
        const manual = makeSession({ seed: compressibleSeed, journal });
        await manual.session.forceCompact({ keepTurns: 1 });

        expect(recorded).toHaveLength(2);
        expect(recorded[0]).toMatchObject({
            origin: 'auto',
            reason: '水位到触发线（上下文用量 ≥ min(W × ceilingRatio, W − 输出预留 − 余量)）',
            source: 'turn-engine',
            contextId: expect.stringMatching(/^ctx-/),
        });
        expect(recorded[1]).toMatchObject({ origin: 'manual', contextId: expect.stringMatching(/^ctx-/) });
        // 两次压缩的上下文段 id 不相同（每次压缩一个段）
        expect(recorded[0]!['contextId']).not.toBe(recorded[1]!['contextId']);
    });

    it('手动 forceCompact：保留 0 轮 = 压到头（一条不留）', async () => {
        const h = makeSession({ seed: compressibleSeed });
        const before = h.session.stats().entries;

        const event = await h.session.forceCompact({ keepTurns: 0 });

        expect(event).not.toBeNull();
        // 2026-12-16 用户：可调保留轮次、默认 0（真 0 轮 = dropAll）
        expect(event?.dropped).toBe(before);
        expect(JSON.stringify(h.session.context())).not.toContain('最新一句');
        expect(JSON.stringify(h.session.context())).not.toContain('早期WorkItem');
    });

    it('压缩说明带找回指引：被折轮号 + api.chat.sessionHistory 入口', async () => {
        const h = makeSession({ seed: compressibleSeed });
        const event = await h.session.forceCompact({ keepTurns: 0 });

        expect(event).not.toBeNull();
        const ctx = JSON.stringify(h.session.context());
        expect(ctx).toContain('api.chat.sessionHistory');
        // 被折的是轮 1 与轮 2，且轮范围写进了说明
        expect(ctx).toContain('轮 1–2');
    });

    it('手动 forceCompact：保留 1 轮 = 只留最后一轮', async () => {
        const h = makeSession({ seed: compressibleSeed });
        const before = h.session.stats().entries;

        const event = await h.session.forceCompact({ keepTurns: 1 });

        expect(event).not.toBeNull();
        expect(event?.dropped).toBeGreaterThan(0);
        expect(event?.dropped).toBeLessThan(before);
        expect(h.session.stats().entries).toBeLessThan(before);
        // 最后一轮原样留着，上一轮没了
        expect(JSON.stringify(h.session.context())).toContain('最新一句');
        expect(JSON.stringify(h.session.context())).not.toContain('早期WorkItem');
    });

    it('手动 forceCompact：单轮且保留 1 轮 ⇒ 没有可压的（切点必须在 user 上）', async () => {
        const seed = () => ({
            entries: [
                { message: { role: 'user' as const, content: '很短的一句WorkItem' }, origin: 'public' as const, turn: 1 },
                {
                    message: { role: 'assistant' as const, content: '很短的一句回复' },
                    origin: 'self' as const,
                    turn: 1,
                },
            ],
        });
        const h = makeSession({ seed });
        const event = await h.session.forceCompact({ keepTurns: 1 });
        expect(event).toBeNull();
        expect(h.session.stats().entries).toBe(2);
    });

    it('手动压缩只留账本事件（compact），不再广播进度（状态机已拆）', async () => {
        const compactor = createSummaryCompactor({
            providerStrategies: testProviderStrategies,
            modelKey: () => 'm',
            sessionId: 'bot:test',
            generateSummary: async () => JSON.stringify({ conclusions: ['C'], changes: [], todos: [], open: [] }),
        });
        const h = makeSession({ seed: compressibleSeed, compactor });

        const event = await h.session.forceCompact({ keepTurns: 1, strategy: 'summary' });

        expect(event).not.toBeNull();
        expect(event?.summarized).toBe(true);
        // 进度事件（running/done）随压缩 bot 化一并拆除：会话里只有给账本看的 compact 一条
        expect(h.events.filter((entry) => entry.type === 'compact')).toHaveLength(1);
    });

    it('providedSummary：摘要不调 LLM，直接用调用方给的（compress 工具的 summary）', async () => {
        let llmCalls = 0;
        const compactor = createSummaryCompactor({
            providerStrategies: testProviderStrategies,
            modelKey: () => 'm',
            sessionId: 'bot:test',
            generateSummary: async () => {
                llmCalls += 1;
                return JSON.stringify({ conclusions: ['不该被调'], changes: [], todos: [], open: [] });
            },
        });
        const h = makeSession({ seed: compressibleSeed, compactor });

        const event = await h.session.forceCompact({ keepTurns: 1, providedSummary: '【bot 自写的摘要】结论 X' });

        expect(event?.summarized).toBe(true);
        expect(event?.summary).toContain('bot 自写的摘要');
        expect(llmCalls).toBe(0);
        // 写进折叠说明：模型下一轮看到的就是它
        expect(h.session.stats().summary).toContain('bot 自写的摘要');
    });

    it("recall（strategy='recall'）：只折叠、不调摘要策略（一次 LLM 都不走）", async () => {
        let llmCalls = 0;
        const compactor = createSummaryCompactor({
            providerStrategies: testProviderStrategies,
            modelKey: () => 'm',
            sessionId: 'bot:test',
            generateSummary: async () => {
                llmCalls += 1;
                return JSON.stringify({ conclusions: ['不该被调'], changes: [], todos: [], open: [] });
            },
        });
        const h = makeSession({ seed: compressibleSeed, compactor });

        const event = await h.session.forceCompact({ keepTurns: 1, strategy: 'recall' });

        expect(event).not.toBeNull();
        expect(event?.summarized).toBe(false);
        expect(event?.summary).toBeUndefined();
        expect(event?.summaryError).toBeUndefined();
        // recall = 边界判据还是同一份 simpleCompactor，只是不生成摘要
        expect(event?.strategy).toBe('simple-drop');
        expect(llmCalls).toBe(0);
        expect(h.session.stats().summary).toBeUndefined();
    });

    it("strategy 切换（#350）：'summary' 走摘要策略 / 'recall' 仍 simple-drop", async () => {
        let llmCalls = 0;
        const compactor = createSummaryCompactor({
            providerStrategies: testProviderStrategies,
            modelKey: () => 'm',
            sessionId: 'bot:test',
            generateSummary: async () => {
                llmCalls += 1;
                return JSON.stringify({ conclusions: ['C'], changes: [], todos: [], open: [] });
            },
        });

        const recompute = makeSession({
            seed: compressibleSeed,
            compactor,
            compactSettings: () => ({ ...DEFAULT_COMPACT_SETTINGS, strategy: 'summary' }),
        });
        // 不传 strategy：听配置 strategy → 摘要策略
        const e1 = await recompute.session.forceCompact({ keepTurns: 1 });
        expect(e1?.strategy).toBe('summary-fold-drop');
        expect(e1?.summarized).toBe(true);
        expect(llmCalls).toBe(1);

        const fold = makeSession({
            seed: compressibleSeed,
            compactor,
            compactSettings: () => ({ ...DEFAULT_COMPACT_SETTINGS, strategy: 'recall' }),
        });
        const e2 = await fold.session.forceCompact({ keepTurns: 1 });
        expect(e2?.strategy).toBe('simple-drop');
        expect(e2?.summarized).toBe(false);
        expect(llmCalls).toBe(1);
    });

    it('取消手动压缩：上下文原样、不产生压缩事件', async () => {
        const controller = new AbortController();
        const compactor = createSummaryCompactor({
            providerStrategies: testProviderStrategies,
            modelKey: () => 'm',
            sessionId: 'bot:test',
            // 挂着等取消：真实场景里这正是那次要好几秒的 LLM 调用
            generateSummary: (_prompt, signal) =>
                new Promise((_resolve, reject) => {
                    signal?.addEventListener('abort', () => reject(new Error('aborted')));
                }),
        });
        const h = makeSession({ seed: compressibleSeed, compactor });
        const before = JSON.stringify(h.session.context());

        // 取消只在「有摘要、要等 LLM」时才有意义（默认不摘要时压缩是纯计算、一气呵成）
        const pending = h.session.forceCompact({ keepTurns: 1, strategy: 'summary', signal: controller.signal });
        await sleep(5);
        controller.abort();
        const event = await pending;

        // 取消 = 这次不压：而不是「按新边界压了、只是没摘要」
        expect(event).toBeNull();
        expect(JSON.stringify(h.session.context())).toBe(before);
        expect(h.events.some((entry) => entry.type === 'compact')).toBe(false);
    });

    it('运行中也能手动压：本轮输入还在 pending，不参与这次压缩也不会丢', async () => {
        const h = makeSession({ hangOnAbort: true, compactor: simpleCompactor });
        const running = h.session.post({ messageId: 'm1', text: '你好' });
        await sleep(1);

        // 运行中不拦（回归 regressions.test.ts::F 就靠这条：压缩不得吞掉在跑的那一句）
        const event = await h.session.forceCompact({ keepTurns: 1 });
        expect(event).toBeNull(); // 已入账的 transcript 还没东西可压
        h.session.cancel();
        await running;
        // 本轮输入收尾时照样入账：运行中那次压缩没有把它弄丢
        expect(JSON.stringify(h.session.context())).toContain('你好');
    });

    it('压缩事件带上摘要正文，stats 也看得到（模型此刻的承接信息）', async () => {
        const compactor = createSummaryCompactor({
            providerStrategies: testProviderStrategies,
            modelKey: () => 'm',
            sessionId: 'bot:test',
            generateSummary: async () =>
                JSON.stringify({ conclusions: ['保留结论'], changes: [], todos: [], open: [] }),
        });
        const h = makeSession({ seed: compressibleSeed, compactor });

        const event = await h.session.forceCompact({ keepTurns: 1, strategy: 'summary' });

        expect(event?.summarized).toBe(true);
        expect(event?.summary).toContain('保留结论');
        expect(event?.summaryError).toBeUndefined();
        // stats.summary = 上下文首条说明里的正文（UI 读取处）
        expect(h.session.stats().summary).toContain('保留结论');
    });

    it('摘要失败：压缩照常生效，事件如实标 summaryError', async () => {
        const compactor = createSummaryCompactor({
            providerStrategies: testProviderStrategies,
            modelKey: () => 'm',
            sessionId: 'bot:test',
            generateSummary: async () => {
                throw new Error('401 Invalid API key');
            },
        });
        const h = makeSession({ seed: compressibleSeed, compactor });

        const event = await h.session.forceCompact({ keepTurns: 1, strategy: 'summary' });

        // 压缩不能因为摘要失败而回滚：压不下去就直接超窗
        expect(event).not.toBeNull();
        expect(JSON.stringify(h.session.context())).not.toContain('工具输出');
        expect(event?.summarized).toBe(false);
        expect(event?.summaryError).toContain('401');
        expect(h.session.stats().summary).toBeUndefined();
    });

    it('stats 反映当前规模与真实用量', async () => {
        const h = makeSession();
        await h.session.post({ messageId: 'm1', text: '你好' });

        const stats = h.session.stats();
        expect(stats.entries).toBe(2);
        expect(stats.chars).toBeGreaterThan(0);
        expect(stats.compactions).toBe(0);
        expect(stats.strategy).toBe('summary-fold-drop');
    });

    it('triggerSnapshot（Work #350 u4）：同一份「判定条件 + 当前位置」进 stats().triggers', async () => {
        const h = makeSession({ seed: compressibleSeed, windowTokens: 20_000, compactSettings: SMALL_CEILING });
        const t = h.session.stats().triggers;
        expect(t).toBeDefined();
        // 水位：triggerTokens = 预算窗口 × ceilingRatio（20k 窗口）
        expect(t!.watermark.ceilingRatio).toBe(0.2);
        expect(t!.watermark.triggerTokens).toBeGreaterThan(0);
        expect(t!.watermark.usedTokens).toBeGreaterThan(0);
        // 缓存 TTL / 命中率降幅的共用门槛（= 发请求前判定同一份）
        expect(t!.cacheTtl.minTokens).toBe(100_000);
        expect(t!.cacheTtl.tokens).toBe(t!.watermark.usedTokens);
        expect(t!.cacheHitDrop.threshold).toBe(0.1);
        // 没注入 TTL / 没请求过 → 相应字段缺席（而不是编个数）
        expect(t!.cacheTtl.ttlMs).toBeUndefined();
        expect(t!.cacheTtl.idleMs).toBeUndefined();
        expect(t!.cacheHitDrop.missProb).toBeUndefined();
    });

    it('压缩水位取最后一步的上下文占用，不取整轮各步之和', async () => {
        // 造一场「40 步累计 8.5M、真实上下文 20 万」的多步轮次（2026-11-28 的真实数字）。
        // 窗口 1M ⇒ 触发线 900k：用 lastUsage=8.5M 会误压；用 lastUsage=200k 不压。
        const h = makeSession({
            windowTokens: 1_000_000,
            usage: {
                total: { inputTokens: 8_500_000, outputTokens: 18_000 },
                context: { inputTokens: 200_000, outputTokens: 900 },
            },
        });
        await h.session.post({ messageId: 'm1', text: '你好' });
        // 水位已被纠正为最后一步的 20 万（不是 850 万）
        expect(h.session.stats().usage).toEqual({ inputTokens: 200_000, outputTokens: 900 });
        // 本轮总用量仍按计费口径进结算行
        expect(h.ends.at(-1)?.usage).toEqual({ inputTokens: 8_500_000, outputTokens: 18_000 });

        // 下一轮开头不该再压（旧口径会在这里误触发一次）
        await h.session.post({ messageId: 'm2', text: '继续' });
        expect(h.session.stats().compactions).toBe(0);
        expect(h.events.some((event) => event.type === 'compact')).toBe(false);
    });

    it('增量日志：轮开始 / 用户消息 / 每步产出 / 轮末检查点都按顺序写', async () => {
        const calls: Array<{ kind: string; payload: unknown }> = [];
        const journal = {
            load: () => undefined,
            begin: (turn: { turn: number; turnId: string }) => calls.push({ kind: 'begin', payload: turn }),
            append: (entries: readonly unknown[]) => calls.push({ kind: 'append', payload: entries }),
            toolStart: (call: unknown) => calls.push({ kind: 'toolStart', payload: call }),
            commit: (snapshot: unknown) => calls.push({ kind: 'commit', payload: snapshot }),
        };
        const h = makeSession({ journal });
        await h.session.post({ messageId: 'm1', text: '你好' });

        // begin 在最前（崩溃后才知道这轮没闭合）
        expect(calls[0]?.kind).toBe('begin');
        // 用户消息先于模型产出落盘
        expect(calls[1]?.kind).toBe('append');
        expect((calls[1]?.payload as Array<{ message: { role: string } }> | undefined)?.[0]?.message.role).toBe('user');
        // 每步产出也落盘（assistant 原文）
        expect(calls[2]?.kind).toBe('append');
        expect((calls[2]?.payload as Array<{ message: { role: string } }> | undefined)?.[0]?.message.role).toBe(
            'assistant',
        );
        // 轮末检查点包含最终 transcript（用户 + assistant）
        const commit = calls.at(-1)!;
        expect(commit.kind).toBe('commit');
        expect((commit.payload as { entries: unknown[] }).entries).toHaveLength(2);
    });
});

describe('turn.end 记下**实际生效**的模型（2026-12-05 用户要求）', () => {
    // 背景：用户刚踩过「换了模型没生效」，要求随时能看见当前模型、且每个请求单独留痕。
    // 而第一版实现写的是 `this.modelKey` —— 那是「房间显式选过的模型」，没选时是空串，
    // 真实在跑的是回退到数据根 defaultModel 的那个。结果整列 model_key 都是空（实测）。
    it('房间显式选了模型 → 记它', async () => {
        const h = makeSession({ modelKey: 'gh@commandcode/deepseek/deepseek-v4.1-flash' });
        await h.session.post({ messageId: 'm1', text: '你好' });
        expect(h.ends[0]?.modelKey).toBe('gh@commandcode/deepseek/deepseek-v4.1-flash');
    });

    it('房间没选（空串）→ 取回退之后的那个；回退也取不到时给空串（不编）', async () => {
        // 这一条锁的是「走的是 effectiveModelKey() 而不是 this.modelKey」：
        //   · this.modelKey 是「房间显式选过的」，没选时就是空串；
        //   · 真实在跑的是回退到数据根 defaultModel 之后那个。
        // 测试环境必须**真的没有** model.yaml，这条才成立（2026-12-09 修）：
        // 以前假设「环境没配置」，但开发机 shell 里通常有 DIY_MODEL_CONFIG / DIY_HOME
        // （agent 自己就跑在 ~/.diy 数据根上），于是回退到了一个真模型 —— 测试在别的机器上绿、
        // 在这台机器上红。现在显式清掉两个变量，断言不变：
        // 若实现写成 this.modelKey，字段会是 undefined（没赋值）；
        // 走 effectiveModelKey()，字段是空串（赋了、只是没有默认模型可退）。
        const savedConfig = process.env['DIY_MODEL_CONFIG'];
        const savedHome = process.env['DIY_HOME'];
        delete process.env['DIY_MODEL_CONFIG'];
        delete process.env['DIY_HOME'];
        try {
            const h = makeSession({ modelKey: '' });
            await h.session.post({ messageId: 'm1', text: '你好' });
            expect(h.ends[0]).toHaveProperty('modelKey');
            expect(h.ends[0]?.modelKey).toBe('');
        } finally {
            if (savedConfig === undefined) delete process.env['DIY_MODEL_CONFIG'];
            else process.env['DIY_MODEL_CONFIG'] = savedConfig;
            if (savedHome === undefined) delete process.env['DIY_HOME'];
            else process.env['DIY_HOME'] = savedHome;
        }
    });

    it('失败轮也记（没有 usage / pricing 时照样知道用的哪个模型）', async () => {
        const h = makeSession({ modelKey: 'gh@commandcode/meta/muse-spark-1.3-contributor', fail: '429' });
        await h.session.post({ messageId: 'm1', text: '你好' });
        expect(h.ends[0]?.modelKey).toBe('gh@commandcode/meta/muse-spark-1.3-contributor');
        expect(h.ends[0]?.usage).toBeUndefined();
    });
});

describe('输出预算：本轮用户消息（pending）要算进去（#751 修补）', () => {
    it('粘贴 2 万字：max_tokens 被收窄，而不是照发模型上限', async () => {
        // 窗口 30k、模型上限按缺省 16k：粘贴 20k 字后「窗口 − 输入 − 余量」不够 16k
        const h = makeSession({ windowTokens: 30_000 });
        await h.session.post({ messageId: 'm1', text: '长'.repeat(20_000) });
        expect(h.budgets[0]).toBeGreaterThan(0);
        expect(h.budgets[0]).toBeLessThan(16_384);
    });

    it('对照：短消息 + 大窗口 ⇒ 一个数都不缩（原样 16k）', async () => {
        const h = makeSession({ windowTokens: 100_000 });
        await h.session.post({ messageId: 'm1', text: '短消息' });
        expect(h.budgets[0]).toBe(16_384);
    });
});

// ── u40：同一条人的话在请求里出现两次（真机 10/10 轮）──────────────────────
//
// 形态：房间**先**把条目广播给别人（`ingest` 进 pending），**后**把这条投给本 bot（`post`）。
// `post()` 那一刻算 `alreadyInContext` 时条目已在 pending 里 ⇒ 本该判成「已在上下文」；
// 反过来（先 post 后 ingest）就判不出来，于是 `drainPending()` 把条目并进 transcript 之后，
// `userEntries` 又追加了一份 —— 同一句话在请求里出现两次，白花 token 还让模型看见重复。
describe('同一条消息既被 ingest 又被投递：请求里只出现一次', () => {
    const entry: TimelineEntry = {
        kind: 'say',
        seq: 1,
        at: 1_700_000_000_000,
        chat: 'chat:1',
        author: { id: 'human:我', name: '我', color: '', role: 'human' },
        text: '用 bash 跑 echo exec-ok',
    };

    it('先 ingest 后 post（真机顺序）⇒ 一条', async () => {
        const h = makeSession();
        h.session.ingest(entry);
        await h.session.post({ messageId: 'm1', text: entry.text, entry });
        const count = h.seen[0]!.filter(
            (message) => message.role === 'user' && JSON.stringify(message.content).includes('echo exec-ok'),
        ).length;
        expect(count).toBe(1);
    });

    it('先 post 后 ingest（反序）⇒ 也只一条', async () => {
        const h = makeSession();
        const running = h.session.post({ messageId: 'm1', text: entry.text, entry });
        h.session.ingest(entry);
        await running;
        const count = h.seen[0]!.filter(
            (message) => message.role === 'user' && JSON.stringify(message.content).includes('echo exec-ok'),
        ).length;
        expect(count).toBe(1);
    });
});

// ── u40 线索二：上一轮失败（429）后重发同一句 ⇒ 会不会变成两份？─────────────
describe('失败轮之后重发同一句：请求里只应有一份', () => {
    it('第一次 run 失败 → 再发同样的文本', async () => {
        const h = makeSession({ fail: '模型额度已用尽（gateway/429）' });
        await h.session.post({ messageId: 'm1', text: '同一句话' });
        await sleep(10);
        await h.session.post({ messageId: 'm2', text: '同一句话' });
        const last = h.seen[h.seen.length - 1] ?? [];
        const count = last.filter(
            (message) => message.role === 'user' && JSON.stringify(message.content).includes('同一句话'),
        ).length;
        expect(count).toBe(1);
    });
});
