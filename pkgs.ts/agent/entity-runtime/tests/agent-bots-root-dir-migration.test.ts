// agent-bots-root-dir-migration.test.ts —— 迁移 156（agent_bots 去冗余与目录约束，Work #256 u3）。
//
// 锁住的口径（docs/plans/2026-12-29-agent-bots-a.md）：
//   · 保留 type（CHECK project / worker / assistant / global）；删 origin、entity_kind；
//   · entity_ref → root_dir；project bot 必须绑非空目录（缺的先按 work_projects.dir 回填）；
//   · worker bot 与 work_worker_leases 1:1（worker_bot_id 唯一索引）；
//   · done() / 幂等；缺目录 / 非法 type / 重复租约 明确报错。

import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';

import { migrations, type MigrationRuntime } from '@diy-agent/migration';

const MIGRATION_ID = 'agent-bots-root-dir';

function makeRuntime(db: DatabaseSync, logs: string[] = []): MigrationRuntime {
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
    } as unknown as MigrationRuntime;
}

/** 迁移 156 之前的库形态（146 加了 origin/entity_kind/entity_ref；155 加了 account_id） */
function oldDb(): DatabaseSync {
    const db = new DatabaseSync(':memory:');
    db.exec(`
        CREATE TABLE agent_bots (
            id TEXT PRIMARY KEY,
            type TEXT NOT NULL,
            model_key TEXT,
            deleted_at INTEGER,
            color TEXT,
            instructions TEXT,
            reasoning_effort TEXT,
            state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active','paused','stopped')),
            domain_id TEXT,
            origin TEXT,
            entity_kind TEXT,
            entity_ref TEXT,
            parent_bot_id TEXT,
            account_id TEXT
        );
        CREATE UNIQUE INDEX agent_bots_domain ON agent_bots(domain_id) WHERE domain_id IS NOT NULL;
        CREATE TABLE work_projects (id TEXT PRIMARY KEY, name TEXT, dir TEXT);
        CREATE TABLE work_worker_leases (
            id TEXT PRIMARY KEY,
            work_id TEXT NOT NULL,
            parent_bot_id TEXT NOT NULL,
            worker_bot_id TEXT NOT NULL,
            session_id TEXT NOT NULL,
            fencing_token INTEGER NOT NULL,
            status TEXT NOT NULL DEFAULT 'active',
            heartbeat_at INTEGER NOT NULL,
            expires_at INTEGER NOT NULL,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            ended_at INTEGER
        );
        CREATE INDEX work_worker_leases_worker ON work_worker_leases(worker_bot_id);
    `);
    db.prepare("INSERT INTO work_projects (id, name, dir) VALUES ('p1', '项目一', '/tmp/p1')").run();
    db.prepare("INSERT INTO work_projects (id, name, dir) VALUES ('p2', '项目二', '/tmp/p2')").run();
    const bot = db.prepare(
        'INSERT INTO agent_bots (id, type, model_key, deleted_at, color, instructions, reasoning_effort, state, domain_id, origin, entity_kind, entity_ref, parent_bot_id, account_id) ' +
            'VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    );
    // 缺 entity_ref 的 project bot（对应项目有 dir → 回填）
    bot.run('b-proj', 'project', 'm@prov/x', null, '#000', 'i', 'low', 'active', 'p1', 'entity', 'dir', null, null, 'ma_a');
    // 已有 entity_ref 的 project bot
    bot.run('b-proj2', 'project', null, null, '#001', '', null, 'paused', 'p2', 'entity', 'dir', '/tmp/p2', null, null);
    // worker bot（origin=worker；无 root_dir）
    bot.run('b-worker', 'worker', null, null, '#fbbf24', 'w', null, 'active', 'sess-1', 'worker', null, null, 'b-proj', null);
    // assistant / global
    bot.run('b-assist', 'assistant', null, null, '#c084fc', 'a', null, 'active', 'page-assistant', null, null, null, null, null);
    bot.run('b-global', 'global', null, null, '#a1a1aa', '', null, 'active', null, null, null, null, null, null);
    db.prepare(
        'INSERT INTO work_worker_leases (id, work_id, parent_bot_id, worker_bot_id, session_id, fencing_token, status, heartbeat_at, expires_at, created_at, updated_at) ' +
            "VALUES ('l1', 'w1', 'b-proj', 'b-worker', 'sess-1', 1, 'active', 1, 2, 1, 1)",
    ).run();
    return db;
}

function migrationOf(): NonNullable<ReturnType<typeof migrations.find>> {
    const migration = migrations.find((item) => item.id === MIGRATION_ID);
    expect(migration).toBeDefined();
    if (migration === undefined) throw new Error(`缺少迁移 ${MIGRATION_ID}`);
    return migration;
}

describe('agent-bots-root-dir 迁移 156', () => {
    it('重建表：删 origin/entity_kind；entity_ref→root_dir（project 缺的回填）；type/root_dir CHECK；租约 worker_bot_id 唯一', () => {
        const db = oldDb();
        const rt = makeRuntime(db);
        const migration = migrationOf();
        expect(migration.done(rt)).toBe(false);

        migration.up(rt);

        const cols = rt.columns('agent_bots');
        expect(cols.has('root_dir')).toBe(true);
        expect(cols.has('origin')).toBe(false);
        expect(cols.has('entity_kind')).toBe(false);
        expect(cols.has('entity_ref')).toBe(false);
        expect(migration.done(rt)).toBe(true);

        const rowOf = (id: string): Record<string, unknown> =>
            db.prepare('SELECT * FROM agent_bots WHERE id = ?').get(id) as Record<string, unknown>;
        // project：缺 entity_ref 的按 work_projects.dir 回填；其它列原样保留
        expect(rowOf('b-proj')).toMatchObject({
            type: 'project',
            domain_id: 'p1',
            root_dir: '/tmp/p1',
            model_key: 'm@prov/x',
            instructions: 'i',
            reasoning_effort: 'low',
            account_id: 'ma_a',
        });
        expect(rowOf('b-proj2')).toMatchObject({ root_dir: '/tmp/p2', state: 'paused' });
        // worker：parent_bot_id / domain_id 保留，root_dir 为空（其它 type 可空）
        expect(rowOf('b-worker')).toMatchObject({
            type: 'worker',
            parent_bot_id: 'b-proj',
            domain_id: 'sess-1',
            root_dir: null,
        });
        expect(rowOf('b-assist')).toMatchObject({ type: 'assistant', domain_id: 'page-assistant', root_dir: null });
        expect(rowOf('b-global')).toMatchObject({ type: 'global', domain_id: null });

        // 唯一索引 agent_bots_domain 仍在
        const indexes = (
            db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'agent_bots'").all() as Array<{
                name: string;
                sql: string | null;
            }>
        ).filter((row) => row.sql !== null);
        expect(indexes.some((row) => row.name === 'agent_bots_domain' && /UNIQUE/i.test(row.sql ?? ''))).toBe(true);

        // CHECK：project 必须有非空 root_dir；type 只认四值；worker 可无 root_dir
        expect(() =>
            db.prepare("INSERT INTO agent_bots (id, type, domain_id, root_dir) VALUES ('bad-p', 'project', 'p3', NULL)").run(),
        ).toThrow();
        expect(() =>
            db.prepare("INSERT INTO agent_bots (id, type, domain_id, root_dir) VALUES ('bad-p2', 'project', 'p4', '  ')").run(),
        ).toThrow();
        expect(() =>
            db.prepare("INSERT INTO agent_bots (id, type, domain_id, root_dir) VALUES ('bad-t', 'task', 'p5', '/tmp/p5')").run(),
        ).toThrow();
        expect(() =>
            db.prepare("INSERT INTO agent_bots (id, type, domain_id) VALUES ('ok-w', 'worker', 'sess-2')").run(),
        ).not.toThrow();

        // 租约：worker_bot_id 唯一（一个 worker bot 只能对应一条租约）
        const leaseSql =
            'INSERT INTO work_worker_leases (id, work_id, parent_bot_id, worker_bot_id, session_id, fencing_token, status, heartbeat_at, expires_at, created_at, updated_at) ' +
            "VALUES (?, 'w2', 'b-proj', 'b-worker', ?, 2, 'released', 1, 2, 1, 1)";
        expect(() => db.prepare(leaseSql).run('l2', 'sess-1')).toThrow();
        expect(() => db.prepare(leaseSql).run('l3', 'sess-3')).toThrow();
        // 另一个 worker bot 可以有一条
        expect(() => db.prepare(leaseSql).run('l4', 'sess-4')).toThrow(); // worker_bot_id 仍 b-worker
        db.prepare("INSERT INTO agent_bots (id, type, domain_id) VALUES ('w-2', 'worker', 'sess-5')").run();
        expect(() =>
            db
                .prepare(
                    'INSERT INTO work_worker_leases (id, work_id, parent_bot_id, worker_bot_id, session_id, fencing_token, status, heartbeat_at, expires_at, created_at, updated_at) ' +
                        "VALUES ('l5', 'w3', 'b-proj', 'w-2', 'sess-5', 1, 'active', 1, 2, 1, 1)",
                )
                .run(),
        ).not.toThrow();
        const workerIdx = db
            .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'work_worker_leases_worker'")
            .get() as { sql?: string } | undefined;
        expect(workerIdx?.sql ?? '').toMatch(/UNIQUE/i);

        // 幂等：再跑一次不抛、数据不动
        const before = JSON.stringify(db.prepare('SELECT * FROM agent_bots ORDER BY id').all());
        expect(() => migration.up(rt)).not.toThrow();
        expect(JSON.stringify(db.prepare('SELECT * FROM agent_bots ORDER BY id').all())).toBe(before);
    });

    it('project 仍缺目录 / 非法 type / 租约重复 → 报错并回滚', () => {
        // 1) project bot 没有 dir 可回填
        const db1 = oldDb();
        db1.prepare("INSERT INTO work_projects (id, name, dir) VALUES ('p-nodir', '无目录', NULL)").run();
        db1.prepare(
            "INSERT INTO agent_bots (id, type, domain_id, origin, entity_kind, entity_ref) VALUES ('b-nodir', 'project', 'p-nodir', 'entity', 'dir', NULL)",
        ).run();
        expect(() => migrationOf().up(makeRuntime(db1))).toThrow(/project bot 没有绑定目录/);
        // 回滚：旧列还在，没半迁移
        expect(new Set((db1.prepare('PRAGMA table_info(agent_bots)').all() as Array<{ name: string }>).map((r) => r.name))).toContain(
            'origin',
        );

        // 2) 非法 type
        const db2 = oldDb();
        db2.prepare(
            "INSERT INTO agent_bots (id, type, domain_id, entity_ref) VALUES ('b-legacy', 'flow-run', 'x', NULL)",
        ).run();
        expect(() => migrationOf().up(makeRuntime(db2))).toThrow(/未知 type/);

        // 3) 租约重复（同一个 worker bot 两条租约）
        const db3 = oldDb();
        db3.prepare(
            'INSERT INTO work_worker_leases (id, work_id, parent_bot_id, worker_bot_id, session_id, fencing_token, status, heartbeat_at, expires_at, created_at, updated_at) ' +
                "VALUES ('l2', 'w2', 'b-proj', 'b-worker', 'sess-1', 2, 'released', 1, 2, 1, 1)",
        ).run();
        expect(() => migrationOf().up(makeRuntime(db3))).toThrow(/worker bot 与租约不是 1:1/);
    });
});
