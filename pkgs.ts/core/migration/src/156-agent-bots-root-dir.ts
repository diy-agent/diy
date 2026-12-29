import type { Migration, MigrationRuntime } from './types.js';

/**
 * agent_bots 去冗余与目录约束（2026-12-29，Work #256 u3；设计 docs/plans/2026-12-29-agent-bots-a.md）。
 *
 * 做四件事（幂等）：
 *   1. 删冗余列：`origin`（与 type 完全重合：entity↔project、worker↔worker）、`entity_kind`（恒为 dir）。
 *   2. `entity_ref` 改名 `root_dir`：project bot **必须绑定目录**（非空 CHECK）；缺失的先按
 *      `work_projects.dir` 回填（prod 4 条缺口全有项目目录）；回填后仍缺 → 明确报错。
 *   3. `type` 值域 CHECK：`project` / `worker` / `assistant` / `global`（prod 只用这四值；
 *      113 / 153 之后不该再有 flow-run / task 等旧 type → 有就报错）。
 *   4. worker bot 与 lease 1:1：`work_worker_leases.worker_bot_id` 唯一索引（原来只是普通索引）。
 *
 * 重建表是 SQLite 加表级 CHECK 的常规手法；列与数据原样搬（含 account_id / state / parent_bot_id）。
 */
const BOT_TYPES = ['project', 'worker', 'assistant', 'global'] as const;

function countOf(rt: MigrationRuntime, sql: string): number {
    const row = rt.db.prepare(sql).get() as { n?: unknown } | undefined;
    return Number(row?.n ?? 0);
}

interface BadRow {
    id?: unknown;
    type?: unknown;
    domain_id?: unknown;
    worker_bot_id?: unknown;
    n?: unknown;
}

export const migration: Migration = {
    id: 'agent-bots-root-dir',
    title: 'agent_bots 去冗余与目录约束：删 origin/entity_kind · entity_ref→root_dir · project 必绑目录 · worker bot↔lease 1:1',
    plan: {
        from: 'agent_bots（origin / entity_kind / entity_ref；project bot 目录可空；lease.worker_bot_id 非唯一）',
        to: 'agent_bots（type CHECK 四值；root_dir；project 必须非空 root_dir）/ work_worker_leases(worker_bot_id) UNIQUE',
        note: '重建表搬行：entity_ref→root_dir、project 缺目录按 work_projects.dir 回填；删 origin/entity_kind；lease worker_bot_id 改唯一索引',
        rows: (rt: MigrationRuntime) =>
            rt.hasTable('agent_bots') ? countOf(rt, 'SELECT COUNT(*) AS n FROM agent_bots') : 0,
    },
    done: (rt) => {
        if (!rt.hasTable('agent_bots')) return true;
        const cols = rt.columns('agent_bots');
        return cols.has('root_dir') && !cols.has('origin') && !cols.has('entity_kind') && !cols.has('entity_ref');
    },
    up: (rt) => {
        rt.transaction(() => {
            if (rt.hasTable('agent_bots')) {
                const cols = rt.columns('agent_bots');
                const migrated =
                    cols.has('root_dir') && !cols.has('origin') && !cols.has('entity_kind') && !cols.has('entity_ref');
                if (!migrated) {
                    if (!cols.has('type') || !cols.has('entity_ref')) {
                        throw new Error(
                            'agent_bots 结构不符：迁移 156 期望 146 之后的形态（有 type 与 entity_ref）',
                        );
                    }
                    rebuildAgentBots(rt, cols);
                }
            }
            enforceLeaseOneToOne(rt);
        });
    },
};

/** 重建 agent_bots：删 origin/entity_kind、entity_ref→root_dir、加 type / root_dir 约束 */
function rebuildAgentBots(rt: MigrationRuntime, cols: Set<string>): void {
    // 1. project bot 的 root_dir 缺失 → 先按所属项目的 dir 回填
    let backfilled = 0;
    if (rt.hasTable('work_projects')) {
        const result = rt.db
            .prepare(
                `UPDATE agent_bots
                    SET entity_ref = (SELECT dir FROM work_projects WHERE id = agent_bots.domain_id)
                  WHERE type = 'project' AND (entity_ref IS NULL OR trim(entity_ref) = '')`,
            )
            .run();
        backfilled = Number(result.changes);
    }

    // 2. 回填后仍有缺目录的 project bot → 不静默建约束，报错列出
    const missing = rt.db
        .prepare(
            "SELECT id, domain_id FROM agent_bots WHERE type = 'project' AND (entity_ref IS NULL OR trim(entity_ref) = '') ORDER BY id",
        )
        .all() as BadRow[];
    if (missing.length > 0) {
        const list = missing.map((row) => `${String(row.id)}（project ${String(row.domain_id)}）`).join('、');
        throw new Error(
            `project bot 没有绑定目录：${String(missing.length)} 条（${list}）—— 请先给对应 work_projects.dir 补目录，再重跑迁移 156`,
        );
    }

    // 3. type 值域核对（只认四值；有旧 type 说明更早的迁移没清干净）
    const badTypes = rt.db
        .prepare(
            "SELECT type, COUNT(*) AS n FROM agent_bots WHERE type NOT IN ('project','worker','assistant','global') GROUP BY type ORDER BY type",
        )
        .all() as BadRow[];
    if (badTypes.length > 0) {
        const list = badTypes.map((row) => `${String(row.type)}×${String(row.n)}`).join('、');
        throw new Error(`agent_bots 出现未知 type：${list}（只允许 ${BOT_TYPES.join(' / ')}）`);
    }

    // 4. 重建表（旧列可能缺：account_id 155 才加、state 080 才加、parent_bot_id 146 才加 —— 缺的落 NULL / 缺省）
    const stateExpr = cols.has('state') ? 'state' : "'active'";
    const parentExpr = cols.has('parent_bot_id') ? 'parent_bot_id' : 'NULL';
    const accountExpr = cols.has('account_id') ? 'account_id' : 'NULL';
    rt.db.exec(`
        CREATE TABLE agent_bots__new (
            id               TEXT PRIMARY KEY,
            type             TEXT NOT NULL CHECK (type IN ('project','worker','assistant','global')),
            model_key        TEXT,
            deleted_at       INTEGER,
            color            TEXT,
            instructions     TEXT,
            reasoning_effort TEXT,
            state            TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active','paused','stopped')),
            domain_id        TEXT,
            parent_bot_id    TEXT,
            account_id       TEXT,
            root_dir         TEXT,
            CHECK (type <> 'project' OR (root_dir IS NOT NULL AND length(trim(root_dir)) > 0))
        );
        INSERT INTO agent_bots__new (id, type, model_key, deleted_at, color, instructions, reasoning_effort, state, domain_id, parent_bot_id, account_id, root_dir)
        SELECT id, type, model_key, deleted_at, color, instructions, reasoning_effort, ${stateExpr}, domain_id, ${parentExpr}, ${accountExpr}, entity_ref
          FROM agent_bots;
        DROP TABLE agent_bots;
        ALTER TABLE agent_bots__new RENAME TO agent_bots;
        CREATE UNIQUE INDEX IF NOT EXISTS agent_bots_domain ON agent_bots(domain_id) WHERE domain_id IS NOT NULL;
    `);

    rt.log(
        `agent-bots-root-dir：agent_bots 重建 ${String(countOf(rt, 'SELECT COUNT(*) AS n FROM agent_bots'))} 行；删 origin/entity_kind；entity_ref→root_dir（按项目目录回填 ${String(backfilled)} 条）`,
    );
}

/** worker bot ↔ lease 1:1：worker_bot_id 唯一索引（原为普通索引） */
function enforceLeaseOneToOne(rt: MigrationRuntime): void {
    if (!rt.hasTable('work_worker_leases')) return;
    const dupes = rt.db
        .prepare('SELECT worker_bot_id, COUNT(*) AS n FROM work_worker_leases GROUP BY worker_bot_id HAVING COUNT(*) > 1')
        .all() as BadRow[];
    if (dupes.length > 0) {
        const list = dupes.map((row) => `${String(row.worker_bot_id)}×${String(row.n)}`).join('、');
        throw new Error(`worker bot 与租约不是 1:1：${String(dupes.length)} 个 worker bot 有多条租约（${list}）`);
    }
    const bad = rt.hasTable('agent_bots')
        ? countOf(
              rt,
              `SELECT COUNT(*) AS n FROM work_worker_leases l
                 LEFT JOIN agent_bots b ON b.id = l.worker_bot_id
                WHERE b.id IS NULL OR b.type <> 'worker'`,
          )
        : 0;
    rt.db.exec('DROP INDEX IF EXISTS work_worker_leases_worker');
    rt.db.exec('CREATE UNIQUE INDEX work_worker_leases_worker ON work_worker_leases(worker_bot_id)');
    rt.log(
        `agent-bots-root-dir：work_worker_leases 共 ${String(countOf(rt, 'SELECT COUNT(*) AS n FROM work_worker_leases'))} 行；worker_bot_id 唯一索引已建${bad > 0 ? `（注意：${String(bad)} 条租约的 worker bot 缺失或不是 worker type）` : ''}`,
    );
}
