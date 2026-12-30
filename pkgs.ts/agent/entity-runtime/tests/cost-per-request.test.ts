// cost-per-request.test.ts —— 花费按**请求**落账（2026-12-08 用户要求）。
//
// 锁四件事：
//   1. 每步一条 `usage` 记录：同步 append，**不用等轮末**（进程被杀也不丢这一步的账）；
//   2. 轮末 `commit()` 重写日志时 `usage` 不被丢掉（SIDECAR）—— 否则压缩一次
//      「这一轮花了多少」就查不到了；
//   3. 没走到 checkpoint 的轮（崩溃 / 中断）：`load()` 把各请求求和成 `openTurnUsage`，
//      恢复侧靠它补结算行 —— 这正是「出错后没有花费」要修的那条；
//   4. 一个价目都没有 ⇒ 不带 `cost`（缺省 = 不知道，不写 0）。

import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { BOT_A } from './support/harness';
import {
    createMemorySessionJournal,
    createSessionJournal,
    mergeTokenUsage,
    parseJournal,
    type JournalUsageRecord,
} from '@diy-agent/agent/session-journal';

const dirs: string[] = [];

async function tmpFile(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'diy-cost-'));
    dirs.push(dir);
    return join(dir, 'bot-a.jsonl');
}

afterEach(async () => {
    await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const step = (index: number, cost?: number): JournalUsageRecord => ({
    turn: 1,
    turnId: 't1',
    step: index,
    modelKey: 'gh@test/model',
    usage: { inputTokens: 100 * (index + 1), outputTokens: 10 },
    ...(cost === undefined ? {} : { cost }),
});

describe('journal usage 记录', () => {
    it('每步一条同步落盘，不用等轮末', async () => {
        const file = await tmpFile();
        const journal = createSessionJournal(file);
        journal.begin({ turn: 1, turnId: 't1' });
        journal.usage(step(0, 0.001));
        journal.usage(step(1, 0.002));

        // 还没 commit：磁盘上就已经有两条 usage（= 进程此刻被 kill 也丢不了）
        const records = parseJournal(await readFile(file, 'utf8'));
        const usages = records.filter((record) => record.type === 'usage');
        expect(usages).toHaveLength(2);
    });

    it('没走 checkpoint 的轮：各请求求和成 openTurnUsage', async () => {
        const file = await tmpFile();
        const journal = createSessionJournal(file);
        journal.begin({ turn: 1, turnId: 't1' });
        journal.usage(step(0, 0.001));
        journal.usage(step(1, 0.002));

        const snapshot = journal.load();
        expect(snapshot?.openTurnUsage?.turnId).toBe('t1');
        expect(snapshot?.openTurnUsage?.requests).toBe(2);
        expect(snapshot?.openTurnUsage?.usage).toEqual({ inputTokens: 300, outputTokens: 20 });
        expect(snapshot?.openTurnUsage?.cost).toBeCloseTo(0.003, 12);
        expect(snapshot?.openTurnUsage?.modelKey).toBe('gh@test/model');
    });

    it('轮末 commit 重写日志后 usage 还在（压缩 / 收尾都不能吞账）', async () => {
        const file = await tmpFile();
        const journal = createSessionJournal(file);
        journal.begin({ turn: 1, turnId: 't1' });
        journal.usage(step(0, 0.001));
        journal.commit({ turn: 1, collapsed: 0, entries: [], logSeqs: {}, closedTurnId: 't1' });

        const records = parseJournal(await readFile(file, 'utf8'));
        expect(records.filter((record) => record.type === 'usage')).toHaveLength(1);
        // 收尾之后 openTurnUsage 归零：这一轮的账已经由结算行带走
        expect(journal.load()?.openTurnUsage).toBeUndefined();
    });

    it('一个价目都没有 ⇒ 不带 cost（不写 0）', async () => {
        const file = await tmpFile();
        const journal = createSessionJournal(file);
        journal.begin({ turn: 1, turnId: 't1' });
        journal.usage(step(0));
        const snapshot = journal.load();
        expect(snapshot?.openTurnUsage?.cost).toBeUndefined();
        expect(snapshot?.openTurnUsage?.usage.inputTokens).toBe(100);
    });

    it('内存实现与文件版同语义', async () => {
        const journal = createMemorySessionJournal();
        journal.begin({ turn: 1, turnId: 't1' });
        journal.usage(step(0, 0.5));
        expect(journal.load()?.openTurnUsage?.cost).toBeCloseTo(0.5, 12);
    });

    it('缓存桶「有一边没说」就不带，不补 0', async () => {
        const merged = mergeTokenUsage({ inputTokens: 1, outputTokens: 2, cacheReadTokens: 3 }, {
            inputTokens: 10,
            outputTokens: 20,
        });
        expect(merged).toEqual({ inputTokens: 11, outputTokens: 22 });
    });
});

// ── 房间级：失败轮也留下花费（用户 2026-12-08：「当前出错后是没有花费的，不合理」）──
describe('失败轮的花费', () => {
    it('跑到一半 429：结算行仍带已花掉的 tokens（不再空白）', { timeout: 20_000 }, async () => {
        const { makeChat, HUMAN, waitFor } = await import('./support/harness');
        const h = await makeChat({
            run: ((input) => {
                const turnId = input.turnId ?? 'turn';
                return (async function* () {
                    yield { seq: 1, type: 'run.started', turnId, messageId: 'm-1' };
                    // 第一步正常跑完（这一步的钱已经花了）
                    input.onStepUsage?.({
                        step: 0,
                        modelKey: 'm-default',
                        usage: { inputTokens: 1200, outputTokens: 80 },
                        durationMs: 777,
                        startedAt: 1_700_000_000_000,
                        status: 'ok',
                        finishReason: 'stop',
                    });
                    // 第二步上游 429：整轮以失败收尾，收尾代码根本走不到 onUsage
                    yield { seq: 2, type: 'run.failed', turnId, message: '上游返回 429' };
                })();
            }) as never,
        });
        await h.chat.say({ text: '干点活', author: HUMAN });
        await waitFor(async () => !h.chat.busy(), 2000);

        const [fact] = h.store.turnSettlements('chat:1');
        // 失败轮也有账：tokens 是那一步真花掉的量，不是 0、也不是空
        expect(fact?.usage).toEqual({ inputTokens: 1200, outputTokens: 80 });
        expect(fact?.reason).toMatchObject({ type: 'error' });
        // 实时那一侧也推过（界面不必等轮末）
        expect(h.events.some((event) => event.kind === 'turn.usage')).toBe(true);
        // 请求账也带上 119 的三个事实列（TurnEngine → journal.usage → agent_turn_requests）
        const request = h.store.db
            .prepare(
                'SELECT input_tokens, output_tokens, duration_ms, status, finish_reason, started_at FROM agent_turn_requests ORDER BY id DESC LIMIT 1',
            )
            .get() as Record<string, unknown>;
        expect(request).toEqual({
            input_tokens: 1200,
            output_tokens: 80,
            duration_ms: 777,
            status: 'ok',
            finish_reason: 'stop',
            // 请求起始时刻（#272）：info.startedAt → journal → started_at 列
            started_at: 1_700_000_000_000,
        });
    });
});

describe('崩溃恢复的花费', () => {
    it('进程被杀：重启后给中断轮补一条结算行（已花掉的量不再消失）', async () => {
        const { makeChat } = await import('./support/harness');
        const { openTestStore } = await import('./test-store');
        const store = openTestStore(':memory:');
        const first = await makeChat({ store });
        // 模拟「这一轮跑到一半进程被杀」：journal 里开了轮、记了一步用量，但没有 checkpoint；
        // sqlite 里留下 open_turns 标记（真进程崩在这里就是这个形状）
        const journal = store.sessionJournal(BOT_A.id);
        journal.begin({ turn: 1, turnId: 't-crash' });
        journal.usage({
            turn: 1,
            turnId: 't-crash',
            step: 0,
            modelKey: 'm-default',
            usage: { inputTokens: 900, outputTokens: 40 },
        });
        store.openTurn('chat:1', { botId: BOT_A.id, turn: 1, turnId: 't-crash', at: 1_700_000_000_000 });

        // 「重启」：同一个库重装配房间 —— 构造时 reportOpenTurns 收口未闭合的轮
        await makeChat({ store, spec: first.spec });

        const facts = store.turnSettlements('chat:1');
        const crashed = facts.find((fact) => fact.turnId === 't-crash');
        expect(crashed?.usage).toEqual({ inputTokens: 900, outputTokens: 40 });
        expect(crashed?.reason).toMatchObject({ type: 'interrupted', note: 'crashed' });
    });
});

// ── 续跑：崩溃前那一段的花费不能被 upsert 覆盖（2026-12-08 记的 pitfall）──
describe('journal：同一 turnId 续跑不清账', () => {
    it('两次 turn.start + usage 重放出来是累加值；换 turnId 才换桶', async () => {
        const file = await tmpFile();
        const journal = createSessionJournal(file);
        journal.begin({ turn: 1, turnId: 't1' });
        journal.usage(step(0, 0.001));
        // 崩溃 → 续跑：同 turnId 再开一次
        journal.begin({ turn: 1, turnId: 't1' });
        journal.usage(step(1, 0.002));
        expect(journal.load()?.openTurnUsage?.usage).toEqual({ inputTokens: 300, outputTokens: 20 });
        expect(journal.load()?.openTurnUsage?.cost).toBeCloseTo(0.003, 12);

        // 换一轮（新 turnId）→ 桶换掉，不继承上一轮
        journal.begin({ turn: 2, turnId: 't2' });
        journal.usage({ ...step(0, 0.004), turn: 2, turnId: 't2' });
        expect(journal.load()?.openTurnUsage?.turnId).toBe('t2');
        expect(journal.load()?.openTurnUsage?.usage).toEqual({ inputTokens: 100, outputTokens: 10 });
    });
});

describe('续跑轮的花费', () => {
    it('崩溃前已花的量叠进续跑的结算行（不是只剩续跑本次）', async () => {
        const { makeChat, waitFor } = await import('./support/harness');
        const { openTestStore } = await import('./test-store');
        const store = openTestStore(':memory:');

        // 崩溃现场（必须在建房间**之前**造好：房间构造时才会把「未闭合轮已花」读进内存表）：
        // 同一 turnId 已经跑过一步（journal 有账），投递还挂着 pending
        const journal = store.sessionJournal(BOT_A.id);
        journal.begin({ turn: 1, turnId: 't-resume' });
        journal.usage({
            turn: 1,
            turnId: 't-resume',
            step: 0,
            modelKey: 'm-default',
            usage: { inputTokens: 900, outputTokens: 40 },
        });
        store.setDelivery({
            chatId: 'chat:1',
            messageId: 'm-crash',
            botId: BOT_A.id,
            state: 'pending',
            text: '继续干',
            turn: 1,
            turnId: 't-resume',
        });

        // 进程「重启」：重新装配房间（构造时预读 journal 的未闭合用量）
        const h = await makeChat({
            store,
            run: ((input) => {
                const turnId = input.turnId ?? 'turn';
                return (async function* () {
                    yield { seq: 1, type: 'run.started', turnId, messageId: 'm-resume' };
                    input.onStepUsage?.({
                        step: 0,
                        modelKey: 'm-default',
                        usage: { inputTokens: 100, outputTokens: 10 },
                    });
                    yield { seq: 2, type: 'run.finished', turnId, finishReason: 'stop', steps: 1, maxOutputTokens: 0 };
                    yield { seq: 3, type: 'run.completed', turnId };
                })();
            }) as never,
        });

        await (await h.chat.recover());
        await waitFor(async () => !h.chat.busy(), 2000);

        /*
         * #904 之后**续跑开新轮**（旧的「同一个 turnId 接着跑」会让断点前后的消息挤在一轮里、
         * 位置与时间打架），所以结算行挂在新 turnId 上 —— 但崩溃前花掉的那 900/40 必须跟过来，
         * 否则等于那一段白烧（用户 2026-12-08 报过的形状）。
         */
        const rows = store.turnSettlements('chat:1');
        expect(rows).toHaveLength(1);
        expect(rows[0]?.turnId).not.toBe('t-resume');
        expect(rows[0]?.usage).toEqual({ inputTokens: 1000, outputTokens: 50 });
    });

    it('有 openTurn 行时：钱只算一次（不丢也不重复计）', async () => {
        const { makeChat, waitFor } = await import('./support/harness');
        const { openTestStore } = await import('./test-store');
        const store = openTestStore(':memory:');
        const journal = store.sessionJournal(BOT_A.id);
        journal.begin({ turn: 1, turnId: 't-crashed' });
        journal.usage({
            turn: 1,
            turnId: 't-crashed',
            step: 0,
            modelKey: 'm-default',
            usage: { inputTokens: 900, outputTokens: 40 },
        });
        // 崩溃的那一轮在 `turns` 里还开着（真库重启时的样子）
        store.openTurn('chat:1', { botId: BOT_A.id, turn: 1, turnId: 't-crashed', at: 1_700_000_000_000 });
        store.setDelivery({
            chatId: 'chat:1',
            messageId: 'm-crash2',
            botId: BOT_A.id,
            state: 'pending',
            text: '继续干',
            turn: 1,
            turnId: 't-crashed',
        });

        const h = await makeChat({
            store,
            run: ((input) => {
                const turnId = input.turnId ?? 'turn';
                return (async function* () {
                    yield { seq: 1, type: 'run.started', turnId, messageId: 'm-resume2' };
                    input.onStepUsage?.({
                        step: 0,
                        modelKey: 'm-default',
                        usage: { inputTokens: 100, outputTokens: 10 },
                    });
                    yield { seq: 2, type: 'run.finished', turnId, finishReason: 'stop', steps: 1, maxOutputTokens: 0 };
                    yield { seq: 3, type: 'run.completed', turnId };
                })();
            }) as never,
        });

        await (await h.chat.recover());
        await waitFor(async () => !h.chat.busy(), 2000);

        /*
         * 不变量只有一条：**崩溃前那 900/40 与续跑那 100/10，加起来恰好记一次**。
         * 归哪一轮（老轮补 interrupted，还是并进续跑轮）由恢复顺序决定 —— 实测续跑轮先开跑，
         * 于是钱落在续跑轮上；只要总数对、不重复，用户看到的花费就是对的。
         */
        const rows = store.turnSettlements('chat:1');
        const total = rows.reduce(
            (sum, row) => ({
                inputTokens: sum.inputTokens + (row.usage?.inputTokens ?? 0),
                outputTokens: sum.outputTokens + (row.usage?.outputTokens ?? 0),
            }),
            { inputTokens: 0, outputTokens: 0 },
        );
        expect(total).toEqual({ inputTokens: 1000, outputTokens: 50 });
        // 老轮的 open 行已被收掉（不会每次重启都再补一遍）
        expect(store.openTurns('chat:1')).toHaveLength(0);
    });
});
