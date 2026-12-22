import type { DbReader } from '@diy-agent/sqlite';

import { migrations } from './index-list.js';
import type { MigrationRuntime } from './types.js';

/** 库现在是什么版本：已记账多少条 / 一共多少条迁移 */
export interface MigrationVersion {
    /** **代码里**的迁移，库里已记账的条数 */
    applied: number;
    /** 代码里一共多少条 */
    total: number;
    /**
     * 库里记了账、但代码里已经没有的 id。
     *
     * 出现它的唯一原因是「库跑过别的分支 / 版本的迁移」：切分支回来、或某个迁移被删。
     * 这不是「待迁移」，不能拿来卡启动 —— 只配一句警告。
     */
    unknown: string[];
}

/** 库里记了账的迁移 id（没有版本表 = 空集，不报错） */
function recordedIds(db: DbReader): Set<string> {
    try {
        // 2026-12-16 表名迁移：116 之前叫 schema_migrations，之后叫 migration_history
        const has = (name: string): boolean =>
            db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
        const table = has('migration_history') ? 'migration_history' : 'schema_migrations';
        const rows = db.prepare(`SELECT id FROM ${table}`).all() as Array<{ id: string }>;
        return new Set(rows.map((row) => row.id));
    } catch {
        return new Set();
    }
}

/**
 * 「这个库是什么版本」—— 读 `migration_history`。
 *
 * 没有这张表（从没跑过迁移的老库）当 0 算，不报错。
 * 只数**代码里认得的 id**：库里多出来的账不算「已迁」（否则会出现 17/16 这种数）。
 */
export function migrationVersion(db: DbReader): MigrationVersion {
    const total = migrations.length;
    const recorded = recordedIds(db);
    const known = new Set(migrations.map((migration) => migration.id));
    return {
        applied: migrations.filter((migration) => recorded.has(migration.id)).length,
        total,
        unknown: [...recorded].filter((id) => !known.has(id)).sort(),
    };
}

/**
 * 还差哪些迁移（**按版本表**：代码里有、库里没记账的 id）。
 *
 * 启动闸门只认它 —— 不看 `done()`。为什么这是关键：
 * `done()` 是**数据体检**（「这张表还在吗」「还有占位值吗」），它回答的是「数据长得像不像迁过了」，
 * 而版本表回答的是「这条迁移跑过没有」。两者会分叉，最典型的是：
 *   · 一条已经记账的迁移，数据后来又变回 `done() === false`（新人建的房间、数据被回滚）
 *     → 用 `done()` 判「有待迁移」，页面永远停在迁移页，而点「开始迁移」又会被 run() 跳过
 *       （已记账的非 converge 迁移不重跑）→ **人真卡死，无解**；
 *   · converge 类（不变量）本来就该每次启动复查，它永远不该卡启动。
 * 所以：**版本表管「要不要拦」，`done()` 只管「划线要不要重放」（见 run.ts 的基线）。
 */
export function missingMigrations(db: DbReader): string[] {
    const recorded = recordedIds(db);
    return migrations.filter((migration) => !recorded.has(migration.id)).map((migration) => migration.id);
}

/** 一条计划项：旧资源 → 新资源 + 现在做完没有 */
export interface MigrationPlanItem {
    /** 负责它的迁移 id（计划行与执行步骤靠它对齐） */
    step: string;
    from: string;
    to: string;
    note: string;
    /** 源有多少行；-1 = 这个库里没有 */
    rows: number;
    /** 动态说明（体积这类不好放进行数里的信息）；没有就不显示 */
    detail?: string;
    /**
     * 库里现在是不是已经完成（**数据体检**：给「旧资源还有多少」用，不是启动判据）。
     *
     * @deprecated 只在 `withDone: true` 时才会算，**缺省不算**（页面从来没渲染过它，
     * 而它对大库很贵：084 单条 2.2s）。判「迁没迁」请看 `recorded`。
     */
    done?: boolean;
    /** 版本表里有没有它（**这才是「迁没迁」的真源**） */
    recorded: boolean;
}

/** 算计划的口径（必填：调用方必须表态「算哪些、要不要体检」） */
export interface MigrationPlanOptions {
    /**
     * 算哪些迁移。
     *
     * 页面 / 启动路径应当传 `missingMigrations(db)` —— **只算差集**，这是版本表存在的意义；
     * `'all'` 只给诊断与回归测试用（成本随历史条数 × 库体积增长）。
     */
    only: 'all' | readonly string[];
    /**
     * 是否算 `done()`（数据体检）。
     *
     * 缺省 false：它不是「迁没迁」的判据（版本表才是），而它对大库很贵 ——
     * 084 的 `done()` 在生产库上要 2.2s，页面却从来没渲染过这个字段。
     */
    withDone?: boolean;
    /**
     * 是否算 `detail()`（动态说明，如「31 条 / 58.7MB」）。缺省 true。
     *
     * 关掉它只省一次扫描；真正贵的是 `done()`，不是这里。
     */
    withDetail?: boolean;
}

/**
 * 只读地把「迁移计划 + 当前状态」算出来（迁移页用）。
 *
 * 只调 `rows()/detail()/done()`，**从不调 `up()`** —— 所以页面刷新再多次也不会动库。
 * 状态的真源是库本身，不是「点了没点过按钮」：一个早就迁完的库，
 * 打开页面就该显示「已经是迁移后的状态」。
 */
export function migrationPlan(db: DbReader, options: MigrationPlanOptions): MigrationPlanItem[] {
    const notForRead = (): never => {
        throw new Error('迁移计划是只读的：这里不该调写操作');
    };
    const runtime: MigrationRuntime = {
        // 计划只调只读的 done()/rows()：写口能力已全换成 notForRead；读口形状兼容写口这里只作类型桥
        db: db as unknown as MigrationRuntime['db'],
        transaction: <T>(fn: () => T): T => fn(),
        hasTable: (name: string): boolean =>
            db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name = ?").get(name) !== undefined,
        columns: (table: string): Set<string> => {
            const exists = db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name = ?").get(table);
            if (exists === undefined) return new Set();
            return new Set(
                (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((row) => row.name),
            );
        },
        renameToBackup: notForRead,
        createSchema: notForRead,
        legacyRooms: notForRead,
        foldBots: notForRead,
        legacyJournal: notForRead,
        importSessions: notForRead,
        importSessionsState: notForRead,
        offloadToolOutputs: notForRead,
        sessionStorage: {
            // 只读探针不搬文件：计划阶段只读，任何写操作都按「只读期禁止」处理
            collapseRoomKey: notForRead,
            renameBotKeyInRoom: notForRead,
            // 只读探针拿不到 dataRoot；计划里先只报表内行数（文件数在迁移子进程的 detail 里补）
            legacyCount: () => {
                let rows = 0;
                try {
                    const row = db.prepare('SELECT COUNT(*) AS n FROM session_state').get() as
                        | { n: number }
                        | undefined;
                    rows = row === undefined ? 0 : Number(row.n);
                } catch {
                    rows = 0;
                }
                return { rows, files: 0 };
            },
            migrate: notForRead,
            verify: () => ({ ok: '只读探针不校验文件', problems: [] }),
        },
        log: (): void => undefined,
    };

    const recorded = recordedIds(db);
    const wanted =
        options.only === 'all' ? migrations : migrations.filter((migration) => options.only.includes(migration.id));
    const withDone = options.withDone === true;
    const withDetail = options.withDetail !== false;
    /*
     * 2026-12-16 表名迁移（116）之后，历史迁移的 `rows()/detail()/done()` 里写死的旧表名
     * （`entity_items` / `tasks` / …）已不存在 —— 它们查旧名会抛 `no such table`。
     * 这些迁移已经跑完（版本表 116 之后叫 `migration_history`），计划页不该因此崩：
     * 按「没有可报」处理（rows -1 / 无 detail / done true）。116 之前的老库照旧抛，不吞错。
     */
    const postRename = ((): boolean => {
        try {
            return (
                db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'migration_history'").get() !==
                undefined
            );
        } catch {
            return false;
        }
    })();
    const safe = <T>(fallback: T, fn: () => T): T => {
        try {
            return fn();
        } catch (error) {
            if (postRename) return fallback;
            throw error;
        }
    };
    return wanted.map((migration) => {
        // 一次算完的钩子优先：rows 与 detail 来自同一次扫描时（021 / 084），
        // 分别调两个字段就是白扫两遍
        const inspected = safe<{ rows?: number; detail?: string } | undefined>(undefined, () =>
            migration.plan.inspect?.(runtime),
        );
        return {
            step: migration.id,
            from: migration.plan.from,
            to: migration.plan.to,
            note: migration.plan.note,
            rows: inspected?.rows ?? safe(-1, () => migration.plan.rows?.(runtime)) ?? -1,
            detail: withDetail ? (inspected?.detail ?? safe(undefined, () => migration.plan.detail?.(runtime))) : undefined,
            ...(withDone ? { done: safe(true, () => migration.done(runtime)) } : {}),
            recorded: recorded.has(migration.id),
        };
    });
}
