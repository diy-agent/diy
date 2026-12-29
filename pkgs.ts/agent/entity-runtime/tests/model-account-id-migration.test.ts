// model-account-id-migration.test.ts —— 迁移 155（模型账号稳定身份 B1）。
//
// 锁住的口径（docs/plans/2026-12-29-model-account-id-b1.md）：
//   · 三表加 account_id 列；
//   · 按**完整旧 model_key**（account@provider/model）映射 model.yaml 的账号身份回填；
//   · 缺口（NULL / 空 / 坏格式 / 账号不在配置里）保持 NULL 并计数（不阻断）；
//   · 幂等 + done() 判据；与 model.yaml 集成（缺失 account_id 由迁移补齐并回写）；
//   · 双写：setBotModel / saveSettlement / 每请求行都落 account_id（model_key 照旧写快照）。
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { load as loadYaml } from 'js-yaml';
import { afterEach, describe, expect, it } from 'vitest';

import { migrations, type MigrationRuntime } from '@diy-agent/migration';
import { isAccountId, renameAccount } from '@diy-agent/model-catalog';

import { seedBot, openTestStore } from './test-store';

const MIGRATION_ID = 'model-account-id';
const ID_AUG = 'ma_aaaaaaaaaaaaaaaaaaaaaaaa';
const ID_GH = 'ma_bbbbbbbbbbbbbbbbbbbbbbbb';

describe('model-account-id 迁移 155（单元）', () => {
    function makeRuntime(db: DatabaseSync, logs: string[]): MigrationRuntime {
        return {
            db,
            transaction: <T>(fn: () => T): T => {
                db.exec('BEGIN IMMEDIATE');
                try {
                    const result = fn();
                    db.exec('COMMIT');
                    return result;
                } catch (error) {
                    db.exec('ROLLBACK');
                    throw error;
                }
            },
            hasTable: (name: string): boolean =>
                db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined,
            columns: (table: string): Set<string> =>
                new Set(
                    (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: unknown }>).map((row) =>
                        String(row.name ?? ''),
                    ),
                ),
            log: (message: string): void => {
                logs.push(message);
            },
            modelAccountIdentities: () => [
                { providerId: 'opencode-go', name: 'aug', accountId: ID_AUG },
                { providerId: 'commandcode', name: 'gh', accountId: ID_GH },
            ],
        } as unknown as MigrationRuntime;
    }

    function oldDb(): DatabaseSync {
        const db = new DatabaseSync(':memory:');
        db.exec(`
            CREATE TABLE agent_bots (id TEXT PRIMARY KEY, type TEXT NOT NULL, model_key TEXT);
            CREATE TABLE agent_turn_requests (
                id INTEGER PRIMARY KEY AUTOINCREMENT, chat_id TEXT NOT NULL, model_key TEXT
            );
            CREATE TABLE agent_turns (
                chat_id TEXT NOT NULL, turn_id TEXT NOT NULL, bot_id TEXT NOT NULL, model_key TEXT,
                PRIMARY KEY (chat_id, turn_id, bot_id)
            );
        `);
        db.prepare('INSERT INTO agent_bots (id, type, model_key) VALUES (?,?,?)').run(
            'b1',
            'project',
            'aug@opencode-go/deepseek-v4.1-flash',
        );
        db.prepare('INSERT INTO agent_bots (id, type, model_key) VALUES (?,?,?)').run('b2', 'worker', null);
        db.prepare('INSERT INTO agent_bots (id, type, model_key) VALUES (?,?,?)').run(
            'b3',
            'worker',
            'ghost@opencode-go/x',
        );
        db.prepare('INSERT INTO agent_turn_requests (chat_id, model_key) VALUES (?,?)').run(
            'c1',
            'aug@opencode-go/deepseek-v4.1-flash',
        );
        db.prepare('INSERT INTO agent_turn_requests (chat_id, model_key) VALUES (?,?)').run(
            'c1',
            'aug@opencode-go/other-model',
        );
        db.prepare('INSERT INTO agent_turn_requests (chat_id, model_key) VALUES (?,?)').run('c1', 'not-a-key');
        db.prepare('INSERT INTO agent_turn_requests (chat_id, model_key) VALUES (?,?)').run('c1', '');
        db.prepare('INSERT INTO agent_turns (chat_id, turn_id, bot_id, model_key) VALUES (?,?,?,?)').run(
            'c1',
            't1',
            'b1',
            'gh@commandcode/deepseek/deepseek-v4.1-flash',
        );
        db.prepare('INSERT INTO agent_turns (chat_id, turn_id, bot_id, model_key) VALUES (?,?,?,?)').run(
            'c1',
            't2',
            'b1',
            null,
        );
        return db;
    }

    it('加列 + 按完整旧 model_key 回填；缺口保持 NULL；幂等；done() 判据', () => {
        const migration = migrations.find((item) => item.id === MIGRATION_ID);
        expect(migration).toBeDefined();
        if (migration === undefined) return;

        const db = oldDb();
        const logs: string[] = [];
        const rt = makeRuntime(db, logs);

        expect(migration.done(rt)).toBe(false);
        // 计划行数：有非空 model_key 的行（b1 / b3 / 两条 aug 请求 / 坏格式 / gh 轮 = 6）
        expect(migration.plan.rows?.(rt)).toBe(6);

        migration.up(rt);
        expect(migration.done(rt)).toBe(true);

        // 列都在
        for (const table of ['agent_bots', 'agent_turn_requests', 'agent_turns']) {
            expect(rt.columns(table).has('account_id')).toBe(true);
        }

        // 完整 model_key（含不同 model 段）按账号映射回填
        expect(db.prepare('SELECT account_id, model_key FROM agent_bots WHERE id = ?').get('b1')).toEqual({
            account_id: ID_AUG,
            model_key: 'aug@opencode-go/deepseek-v4.1-flash',
        });
        expect(db.prepare('SELECT account_id FROM agent_bots WHERE id = ?').get('b2')).toEqual({ account_id: null });
        expect(db.prepare('SELECT account_id FROM agent_bots WHERE id = ?').get('b3')).toEqual({ account_id: null });
        expect(
            db
                .prepare('SELECT model_key, account_id FROM agent_turn_requests ORDER BY id')
                .all() as Array<{ model_key: string; account_id: string | null }>,
        ).toEqual([
            { model_key: 'aug@opencode-go/deepseek-v4.1-flash', account_id: ID_AUG },
            { model_key: 'aug@opencode-go/other-model', account_id: ID_AUG },
            { model_key: 'not-a-key', account_id: null },
            { model_key: '', account_id: null },
        ]);
        const turns = db
            .prepare('SELECT turn_id, account_id, model_key FROM agent_turns ORDER BY turn_id')
            .all() as Array<{ turn_id: string; account_id: string | null; model_key: string | null }>;
        expect(turns).toEqual([
            { turn_id: 't1', account_id: ID_GH, model_key: 'gh@commandcode/deepseek/deepseek-v4.1-flash' },
            { turn_id: 't2', account_id: null, model_key: null },
        ]);

        // 回填日志记了每表回填 / 缺口 / 无 model_key 数
        expect(logs.join('\n')).toContain('agent_turn_requests: 回填 2，映射缺口 1，无 model_key 1');
        // 回填后计划行数变成「还没填上的非空键」= 缺口数（b3 + not-a-key = 2）
        expect(migration.plan.rows?.(rt)).toBe(2);

        // 幂等：重跑不炸、不覆盖已回填值
        migration.up(rt);
        expect(db.prepare('SELECT account_id FROM agent_bots WHERE id = ?').get('b1')).toEqual({
            account_id: ID_AUG,
        });
        expect(db.prepare('SELECT account_id FROM agent_turns WHERE turn_id = ?').get('t1')).toEqual({
            account_id: ID_GH,
        });
        db.close();
    });

    it('没有 modelAccountIdentities 能力时只加列（缺口全部保持 NULL）', () => {
        const migration = migrations.find((item) => item.id === MIGRATION_ID);
        if (migration === undefined) return;
        const db = oldDb();
        const logs: string[] = [];
        const rt = makeRuntime(db, logs);
        delete (rt as { modelAccountIdentities?: unknown }).modelAccountIdentities;
        migration.up(rt);
        expect(migration.done(rt)).toBe(true);
        expect(
            (db.prepare('SELECT COUNT(*) AS n FROM agent_bots WHERE account_id IS NOT NULL').get() as { n: number }).n,
        ).toBe(0);
        db.close();
    });
});

describe('model-account-id 与 model.yaml 集成 + 双写', () => {
    let dir = '';
    afterEach(() => {
        if (dir !== '') rmSync(dir, { recursive: true, force: true });
    });

    it('openStore 跑迁移 155：老 model.yaml 的账号被补 account_id 并回写；三条写路径双写', () => {
        dir = mkdtempSync(join(tmpdir(), 'diy-account-id-'));
        const file = join(dir, 'diy.db');
        mkdirSync(join(dir, 'model', 'sources'), { recursive: true });
        writeFileSync(
            join(dir, 'model', 'config.yaml'),
            `stdProviders:
  acme:
    accounts:
      - type: apiKey
        name: one
        data:
          value: sk-one
`,
            'utf-8',
        );

        const store = openTestStore(file);
        const doc = loadYaml(readFileSync(join(dir, 'model', 'config.yaml'), 'utf-8')) as {
            stdProviders: { acme: { accounts: Array<{ account_id?: string }> } };
        };
        const accountId = doc.stdProviders.acme.accounts[0]?.account_id;
        expect(isAccountId(accountId)).toBe(true);

        seedBot(store, { id: 'bot-1', domainId: 'chat-1' });
        store.setBotModel('bot-1', 'one@acme/m1');
        const botRow = store.db
            .prepare('SELECT model_key, account_id FROM agent_bots WHERE id = ?')
            .get('bot-1') as { model_key: string; account_id: string };
        expect(botRow).toEqual({ model_key: 'one@acme/m1', account_id: accountId });

        // 改名后写新名字：account_id 不变（稳定身份），model_key 落新快照
        renameAccount(join(dir, 'model'), 'acme', 'one', 'renamed');
        store.setBotModel('bot-1', 'renamed@acme/m1');
        expect(
            store.db.prepare('SELECT model_key, account_id FROM agent_bots WHERE id = ?').get('bot-1'),
        ).toEqual({ model_key: 'renamed@acme/m1', account_id: accountId });

        // 清模型：两列一起清
        store.setBotModel('bot-1', null);
        expect(
            store.db.prepare('SELECT model_key, account_id FROM agent_bots WHERE id = ?').get('bot-1'),
        ).toEqual({ model_key: null, account_id: null });

        // 解析不了的 modelKey（账号不在配置里）→ account_id NULL，不阻断写入
        store.setBotModel('bot-1', 'ghost@acme/m1');
        expect(
            store.db.prepare('SELECT model_key, account_id FROM agent_bots WHERE id = ?').get('bot-1'),
        ).toEqual({ model_key: 'ghost@acme/m1', account_id: null });

        // saveSettlement：一轮结算双写；第二次没带 modelKey 不抹掉已知值
        store.saveSettlement('chat-1', {
            botId: 'bot-1',
            turnId: 'turn-1',
            turn: 1,
            endedAt: 1,
            modelKey: 'renamed@acme/m1',
        });
        store.saveSettlement('chat-1', { botId: 'bot-1', turnId: 'turn-1', turn: 1, endedAt: 2 });
        expect(
            store.db
                .prepare('SELECT model_key, account_id, ended_at FROM agent_turns WHERE turn_id = ?')
                .get('turn-1'),
        ).toEqual({ model_key: 'renamed@acme/m1', account_id: accountId, ended_at: 2 });

        // 每请求行（session journal 的 usage）双写
        const journal = store.sessionJournal('bot-1');
        journal.usage({
            turn: 1,
            turnId: 'turn-1',
            step: 0,
            modelKey: 'renamed@acme/m1',
            usage: { inputTokens: 10, outputTokens: 2 },
        });
        expect(
            store.db
                .prepare('SELECT chat_id, model_key, account_id FROM agent_turn_requests ORDER BY id DESC LIMIT 1')
                .get(),
        ).toEqual({ chat_id: 'chat-1', model_key: 'renamed@acme/m1', account_id: accountId });

        store.db.close();
    });
});
