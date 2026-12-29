// usage.test.ts —— 用量花费聚合的纯 SQL 语义（分桶 / 无价轮 / 范围过滤）。
//
// 不碰 openStore（那是全 schema）：这里只建 `turns` 一张表 —— 被测的是
// 聚合 SQL 的口径本身，表建得越简单，失败时越能一眼看懂是哪条口径错了。

import { DatabaseSync } from 'node:sqlite';

import { describe, expect, it } from 'vitest';

import { usageSummary } from '../src/usage';

function freshDb(): DatabaseSync {
    const db = new DatabaseSync(':memory:');
    db.exec(`
        CREATE TABLE agent_turns (
            chat_id TEXT NOT NULL,
            bot_id TEXT NOT NULL,
            turn INTEGER NOT NULL,
            started_at INTEGER,
            ended_at INTEGER,
            usage TEXT,
            cost REAL,
            pricing TEXT,
            model_key TEXT,
            account_id TEXT
        );
    `);
    return db;
}

interface Row {
    entity: string;
    turn: number;
    at: number;
    usage?: { inputTokens: number; outputTokens: number; cacheReadTokens?: number; cacheWriteTokens?: number };
    cost?: number;
    model?: string;
    /** 稳定账号身份（B1）：`agent_turns.account_id` */
    accountId?: string;
    /** `model_key` 快照（`account@provider/model`） */
    modelKey?: string;
    /** 计价快照（桶拆钱读它；不给就只写 modelId） */
    pricing?: {
        providerId?: string;
        modelId: string;
        multiplier?: { factor: number; label: string };
        rates?: { input: number; output: number; cacheRead?: number; cacheWrite?: number };
    };
}

function insert(db: DatabaseSync, row: Row): void {
    db.prepare(
        'INSERT INTO agent_turns (chat_id, bot_id, turn, started_at, ended_at, usage, cost, pricing, model_key, account_id) VALUES (?,?,?,?,?,?,?,?,?,?)',
    ).run(
        row.entity,
        `bot-${row.entity}`,
        row.turn,
        row.at,
        row.at,
        row.usage === undefined ? null : JSON.stringify(row.usage),
        row.cost ?? null,
        row.cost === undefined ? null : JSON.stringify(row.pricing ?? { modelId: row.model ?? 'm1' }),
        row.modelKey ?? null,
        row.accountId ?? null,
    );
}

const at = (day: number, hour: number): number => new Date(2026, 10, day, hour).getTime();

describe('usageSummary', () => {
    it('按天分桶：金额、轮数、四个 token 桶各自求和', async () => {
        const db = freshDb();
        insert(db, {
            entity: 'r1',
            turn: 1,
            at: at(29, 10),
            usage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 40 },
            cost: 0.5,
        });
        insert(db, { entity: 'r1', turn: 2, at: at(29, 22), usage: { inputTokens: 200, outputTokens: 20 }, cost: 1.5 });
        insert(db, { entity: 'r2', turn: 1, at: at(30, 9), usage: { inputTokens: 50, outputTokens: 5 }, cost: 0.25 });

        const summary = usageSummary(db, { groupBy: 'day' });

        expect(summary.buckets.map((bucket) => bucket.key).sort()).toEqual(['2026-11-29', '2026-11-30']);
        const day29 = summary.buckets.find((bucket) => bucket.key === '2026-11-29');
        expect(day29?.cost).toBeCloseTo(2, 10);
        expect(day29?.turns).toBe(2);
        expect(day29?.inputTokens).toBe(300);
        expect(day29?.outputTokens).toBe(30);
        expect(day29?.cacheReadTokens).toBe(40);
        expect(summary.total.cost).toBeCloseTo(2.25, 10);
        expect(summary.total.turns).toBe(3);
    });

    it('无价轮单列，不当 0 —— 有轮但一毛钱不算出来，total.turns 与 unpricedTurns 要同时为真', async () => {
        const db = freshDb();
        insert(db, { entity: 'r1', turn: 1, at: at(30, 9), usage: { inputTokens: 10, outputTokens: 1 }, cost: 0.1 });
        insert(db, { entity: 'r1', turn: 2, at: at(30, 10), usage: { inputTokens: 20, outputTokens: 2 } });

        const summary = usageSummary(db, { groupBy: 'day' });

        expect(summary.total.turns).toBe(2);
        expect(summary.total.unpricedTurns).toBe(1);
        expect(summary.total.cost).toBeCloseTo(0.1, 10);
    });

    it('from / to 是半开区间：from 含、to 不含', async () => {
        const db = freshDb();
        insert(db, { entity: 'r1', turn: 1, at: at(29, 10), usage: { inputTokens: 1, outputTokens: 1 }, cost: 0.1 });
        insert(db, { entity: 'r1', turn: 2, at: at(30, 10), usage: { inputTokens: 1, outputTokens: 1 }, cost: 0.2 });

        const summary = usageSummary(db, { from: at(30, 0), to: at(31, 0) });

        expect(summary.total.turns).toBe(1);
        expect(summary.total.cost).toBeCloseTo(0.2, 10);
        expect(summary.from).toBe(at(30, 0));
    });

    it('按模型分桶：pricing 里没有 modelId 的归「(未定价)」，且与无价轮是两件事', async () => {
        const db = freshDb();
        insert(db, {
            entity: 'r1',
            turn: 1,
            at: at(30, 9),
            usage: { inputTokens: 1, outputTokens: 1 },
            cost: 0.1,
            model: 'm1',
        });
        insert(db, {
            entity: 'r1',
            turn: 2,
            at: at(30, 10),
            usage: { inputTokens: 1, outputTokens: 1 },
            cost: 0.3,
            model: 'm2',
        });
        insert(db, { entity: 'r1', turn: 3, at: at(30, 11), usage: { inputTokens: 1, outputTokens: 1 } });

        const summary = usageSummary(db, { groupBy: 'model' });

        const byKey = new Map(summary.buckets.map((bucket) => [bucket.key, bucket]));
        expect(byKey.get('m1')?.cost).toBeCloseTo(0.1, 10);
        expect(byKey.get('m2')?.cost).toBeCloseTo(0.3, 10);
        expect(byKey.get('(未定价)')?.unpricedTurns).toBe(1);
    });

    it('按桶拆钱：输入桶先扣掉读写，cacheWrite 无价时回退 input 价', async () => {
        const db = freshDb();
        // 100 万输入（其中 40 万缓存读、0 写）/ 100 万输出；价：0.15 / 0.6 / 0.003，峰段 ×2
        insert(db, {
            entity: 'r1',
            turn: 1,
            at: at(30, 9),
            usage: { inputTokens: 1_000_000, outputTokens: 1_000_000, cacheReadTokens: 400_000 },
            cost: 0.4,
            pricing: {
                modelId: 'm1',
                multiplier: { factor: 2, label: 'peak' },
                rates: { input: 0.15, output: 0.6, cacheRead: 0.003 },
            },
        });

        const total = usageSummary(db, { groupBy: 'day' }).total;

        // 输入 (100 - 40) 万 × 0.15 × 2 = 0.18；缓存读 40 万 × 0.003 × 2 = 0.0024；输出 100 万 × 0.6 × 2 = 1.2
        expect(total.inputCost).toBeCloseTo(0.18, 10);
        expect(total.cacheReadCost).toBeCloseTo(0.0024, 10);
        expect(total.outputCost).toBeCloseTo(1.2, 10);
        expect(total.cacheWriteCost).toBeCloseTo(0, 10);
    });

    it('按 bot 分桶时带上所属房间（最近出现的那间）', async () => {
        const db = freshDb();
        insert(db, { entity: 'chat-a', turn: 1, at: at(30, 9), usage: { inputTokens: 1, outputTokens: 1 }, cost: 0.1 });
        insert(db, {
            entity: 'chat-b',
            turn: 2,
            at: at(30, 10),
            usage: { inputTokens: 1, outputTokens: 1 },
            cost: 0.2,
        });

        const summary = usageSummary(db, { groupBy: 'bot' });
        const bucket = summary.buckets[0];
        expect(bucket?.chatId).toBeDefined();
        // 同一个 bot 在两间房都跑过 → 取最近出现的那间
        expect(bucket?.chatId).toBe('chat-b');
    });

    it('chatId 收窄：同一个 bot 在两个房间的数字不能串（工作流名册那个 bug）', async () => {
        const db = freshDb();
        // 同一个 bot（任务助手被借到工作流房）：任务房 360 轮、工作流房 4 轮
        const shared = 'bot-shared';
        const put = (entity: string, turn: number, cost: number): void => {
            db.prepare(
                'INSERT INTO agent_turns (chat_id, bot_id, turn, started_at, ended_at, usage, cost, pricing) VALUES (?,?,?,?,?,?,?,?)',
            ).run(
                entity,
                shared,
                turn,
                at(30, 9),
                at(30, 9),
                JSON.stringify({ inputTokens: 10, outputTokens: 1 }),
                cost,
                JSON.stringify({ modelId: 'm1' }),
            );
        };
        for (let turn = 1; turn <= 3; turn += 1) put('task-chat', turn, 10);
        put('flow-chat', 1, 0.5);

        // 不收窄 = 全实例按 bot 合（名册以前拿的就是这个数）
        const whole = usageSummary(db, { groupBy: 'bot' }).buckets.find((bucket) => bucket.key === shared);
        expect(whole?.turns).toBe(4);
        expect(whole?.cost).toBeCloseTo(30.5, 10);

        // 收窄到工作流房：只有那 1 轮
        const scoped = usageSummary(db, { groupBy: 'bot', chatId: 'flow-chat' });
        expect(scoped.buckets).toHaveLength(1);
        expect(scoped.buckets[0]?.turns).toBe(1);
        expect(scoped.buckets[0]?.cost).toBeCloseTo(0.5, 10);
        // 合计也跟着收窄（`total` 与 `buckets` 必须同范围，否则「合计 ≠ 各行之和」）
        expect(scoped.total.turns).toBe(1);
        expect(scoped.total.cost).toBeCloseTo(0.5, 10);
    });

    it('没跑过任何轮：buckets 空、total.turns = 0（与「有轮但没价」区分）', async () => {
        const db = freshDb();
        const summary = usageSummary(db);
        expect(summary.buckets).toEqual([]);
        expect(summary.total.turns).toBe(0);
        expect(summary.total.unpricedTurns).toBe(0);
    });

    it('模型桶按 account_id + provider + model 聚合：同模型不同账号分开', async () => {
        const db = freshDb();
        const base = {
            entity: 'r1',
            at: at(30, 9),
            usage: { inputTokens: 1, outputTokens: 1 },
            pricing: { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash' },
        };
        insert(db, { ...base, turn: 1, cost: 0.1, accountId: 'ma_a', modelKey: 'aug@opencode-go/deepseek-v4.1-flash' });
        insert(db, {
            ...base,
            turn: 2,
            cost: 0.2,
            accountId: 'ma_b',
            modelKey: 'fatfatjing@opencode-go/deepseek-v4.1-flash',
        });

        const summary = usageSummary(db, { groupBy: 'model' });
        expect(summary.buckets.map((b) => b.key).sort()).toEqual([
            'ma_a@opencode-go/deepseek-v4.1-flash',
            'ma_b@opencode-go/deepseek-v4.1-flash',
        ]);
        const a = summary.buckets.find((b) => b.key.startsWith('ma_a@'));
        expect(a?.cost).toBeCloseTo(0.1, 10);
        expect(a?.accountId).toBe('ma_a');
        expect(a?.provider).toBe('opencode-go');
        expect(a?.model).toBe('deepseek-v4.1-flash');
    });

    it('账号改名后旧行（旧名字快照）与新行（新名字快照）按同一个 account_id 合桶', async () => {
        const db = freshDb();
        const base = {
            entity: 'r1',
            at: at(30, 9),
            usage: { inputTokens: 1, outputTokens: 1 },
            accountId: 'ma_same',
            pricing: { providerId: 'opencode-go', modelId: 'm1' },
        };
        // 同一天两轮：一轮模型名是旧的账号名，一轮是改名后的
        insert(db, { ...base, turn: 1, cost: 0.1, modelKey: 'oldname@opencode-go/m1' });
        insert(db, { ...base, turn: 2, cost: 0.2, modelKey: 'newname@opencode-go/m1' });

        const summary = usageSummary(db, { groupBy: 'model' });
        expect(summary.buckets).toHaveLength(1);
        expect(summary.buckets[0]?.key).toBe('ma_same@opencode-go/m1');
        expect(summary.buckets[0]?.turns).toBe(2);
        expect(summary.buckets[0]?.cost).toBeCloseTo(0.3, 10);
    });

    it('老行没有 account_id：退回 model_key 的账号名 + provider/model 解析', async () => {
        const db = freshDb();
        insert(db, {
            entity: 'r1',
            turn: 1,
            at: at(30, 9),
            usage: { inputTokens: 1, outputTokens: 1 },
            cost: 0.1,
            // 没有 account_id、pricing 也没 providerId → provider/model 从 model_key 切出来
            modelKey: 'aug@opencode-go/deepseek-v4.1-flash',
            pricing: { modelId: 'deepseek-v4.1-flash' },
        });

        const summary = usageSummary(db, { groupBy: 'model' });
        expect(summary.buckets.map((b) => b.key)).toEqual(['aug@opencode-go/deepseek-v4.1-flash']);
        expect(summary.buckets[0]?.accountId).toBeUndefined();
        expect(summary.buckets[0]?.provider).toBe('opencode-go');
        expect(summary.buckets[0]?.model).toBe('deepseek-v4.1-flash');
    });
});
