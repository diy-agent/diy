// flow-backfill.ts —— 批 24 一次性回填（迁移 144-task-flow 之后、批次类型退役）：
//
//   ① 项目 work_spec_id 为空 → 用推导出的那份工作规范（没有 flow 的 → 默认演示规范）；
//   ② 任务 flow_id 为空 → 取最近一条**非 chat** 批的 type，按旧 `<home>/flows.json`（或 .bak）的 types 映射到 flowId
//      （映射不到 = 保留普通聊天；不回退到更早批）；
//   ③ 有 flow 的任务的批：旧打勾态 `{steps:{...}}` → `{ current }`（第一个既未 done 又未 skipped 的阶段；
//      异流在办批 → `__assess__`）；无 flow（普通聊天）的任务的批：flow 置 null（彻底不显示，库保留）；
//   ④ 删掉 `work_batches.type` 列（类型退役）；写 `work_backfill` 标记（幂等：再启动不重复做）。
//
// 抽成独立模块（不在 app.ts 里）是为了**能在生产副本上直接演练**（不启动整个 app）；幂等判据只看
// `work_backfill` 表的 `flow-task-level` 标记（由迁移 144 建表）。
import {
    ASSESS_STAGE,
    legacyTypeToFlowMap,
    type FlowCatalog,
    type LegacyFlowsConfig,
} from '@diy-agent/protocol';
import { readLegacyFlows } from '@diy-agent/diy-runtime';

/** 最小 db 端口（inline 的 AsyncStore.db / sync DbWriter 结构上都能传；一律 await 兼容异步） */
export interface FlowBackfillDb {
    prepare(sql: string): {
        get: (...args: unknown[]) => unknown;
        all: (...args: unknown[]) => unknown;
        run: (...args: unknown[]) => unknown;
    };
}

const MARKER_ID = 'flow-task-level';

type Row = Record<string, unknown>;

/** 批上的 flow JSON 已经是新形状（`{ current }`）→ 返回它的 current（是 undefined = 不是新形状） */
function newShapeCurrentOf(raw: unknown): string | null | undefined {
    if (typeof raw !== 'string' || raw.trim() === '') return undefined;
    try {
        const parsed = JSON.parse(raw) as unknown;
        if (typeof parsed !== 'object' || parsed === null) return undefined;
        if (!('current' in (parsed as Record<string, unknown>))) return undefined;
        const current = (parsed as { current?: unknown }).current;
        return current === null ? null : typeof current === 'string' ? current : null;
    } catch {
        return undefined;
    }
}

function legacyStateOf(raw: unknown): Record<string, { done?: boolean; skipped?: boolean }> | null {
    if (typeof raw !== 'string' || raw.trim() === '') return null;
    try {
        const parsed = JSON.parse(raw) as { steps?: unknown };
        const steps = parsed?.steps;
        return typeof steps === 'object' && steps !== null && !Array.isArray(steps)
            ? (steps as Record<string, { done?: boolean; skipped?: boolean }>)
            : null;
    } catch {
        return null;
    }
}

export interface FlowBackfillResult {
    /** 这次是否真的跑了回填（false = 之前已回填过） */
    ran: boolean;
    tasks: number;
    tasksWithFlow: number;
    batches: number;
    hiddenBatches: number;
}

export async function backfillFlowTaskLevel(
    db: FlowBackfillDb,
    opts: { home: string; catalog: FlowCatalog },
): Promise<FlowBackfillResult> {
    const { catalog } = opts;
    const hasTable = async (name: string): Promise<boolean> => {
        const row = (await db
            .prepare("SELECT 1 AS hit FROM sqlite_master WHERE type='table' AND name = ?")
            .get(name)) as unknown;
        return row !== undefined && row !== null;
    };
    const result: FlowBackfillResult = { ran: false, tasks: 0, tasksWithFlow: 0, batches: 0, hiddenBatches: 0 };
    if (!(await hasTable('work_backfill'))) return result;

    const marker = await db.prepare('SELECT 1 AS hit FROM work_backfill WHERE id = ?').get(MARKER_ID);
    if (marker === undefined || marker === null) {
        result.ran = true;
        const legacyRaw: LegacyFlowsConfig | undefined = await readLegacyFlows(opts.home);
        const typeMap = legacyRaw === undefined ? new Map<string, string | null>() : legacyTypeToFlowMap(legacyRaw);
        const defaultSpec = catalog.specs.find((spec) => spec.builtin === true)?.id ?? catalog.specs[0]?.id ?? null;

        const projects = (await db.prepare('SELECT id, work_spec_id AS spec FROM work_projects').all()) as Row[];
        const projectSpecById = new Map<string, string | null>(
            projects.map((row) => [String(row['id']), row['spec'] === null || row['spec'] === undefined ? null : String(row['spec'])]),
        );

        // 2026-12-28 批退役（迁移 152）后 work_batches 已被删：老批相关的回填已由迁移 152 做完
        const hasBatches = await hasTable('work_batches');
        const tasks = (await db.prepare('SELECT id, project_id AS project, flow_id AS flow FROM work_tasks').all()) as Row[];
        for (const task of tasks) {
            result.tasks += 1;
            const taskId = String(task['id']);
            const rows = hasBatches
                ? ((await db
                      .prepare(
                          'SELECT id, type, closed_at, flow FROM work_batches WHERE task_id = ? ORDER BY updated_at DESC, id DESC',
                      )
                      .all(taskId)) as Row[])
                : [];
            // 任务已经有 flow_id（新数据 / 之前回填过）→ 沿用它；没有才从旧 type 映射推导
            const existing = task['flow'];
            let flowId: string | null = typeof existing === 'string' && existing !== '' ? existing : null;
            if (flowId === null) {
                const firstTyped = rows.find((row) => {
                    const type = row['type'];
                    return typeof type === 'string' && type !== '' && type !== 'chat';
                });
                if (firstTyped !== undefined) {
                    const mapped = typeMap.get(String(firstTyped['type'] ?? '')) ?? null;
                    if (mapped !== null && catalog.flows.some((flow) => flow.id === mapped)) flowId = mapped;
                }
            }
            if (flowId !== null) {
                result.tasksWithFlow += 1;
                await db.prepare('UPDATE work_tasks SET flow_id = ? WHERE id = ? AND flow_id IS NULL').run(flowId, taskId);
                // 项目的工作规范跟 task 的 flow 走：优先按旧 flow 的 scope（工作形式）对同名规范；
                // 对不上再找包含该流的第一个规范；都没有则默认规范
                const projectId = String(task['project'] ?? '');
                const legacyScope = legacyRaw?.flows.find((item) => item.id === flowId)?.scope;
                const scopeSpec =
                    typeof legacyScope === 'string'
                        ? catalog.specs.find((spec) => spec.id === legacyScope && spec.flows.includes(flowId))
                        : undefined;
                const specId =
                    scopeSpec?.id ?? catalog.specs.find((spec) => spec.flows.includes(flowId))?.id ?? defaultSpec;
                if (specId !== null && projectSpecById.get(projectId) === null) {
                    projectSpecById.set(projectId, specId);
                    await db
                        .prepare('UPDATE work_projects SET work_spec_id = ? WHERE id = ?')
                        .run(specId, projectId);
                }
            }
            const flowDef = flowId === null ? undefined : catalog.flows.find((flow) => flow.id === flowId);
            if (!hasBatches) continue;
            for (const row of rows) {
                result.batches += 1;
                if (flowDef === undefined) {
                    result.hiddenBatches += 1;
                    await db
                        .prepare('UPDATE work_batches SET flow = ? WHERE task_id = ? AND id = ?')
                        .run(null, taskId, String(row['id']));
                    continue;
                }
                const alreadyNew = newShapeCurrentOf(row['flow']);
                if (alreadyNew !== undefined) continue; // 已经是 { current } 形状（含 exempt）：原样保留
                const type = typeof row['type'] === 'string' ? row['type'] : '';
                const mapped = type === '' ? null : typeMap.get(type) ?? null;
                const terminal = row['closed_at'] !== null;
                let flowJson: string;
                if (type === 'chat') {
                    // 旧 chat 批（普通聊天，不属流程）：不参与 flow，不拿任务流的第一步套它
                    flowJson = JSON.stringify({ current: null, exempt: true });
                } else {
                    let current: string | null;
                    if (!terminal && mapped !== null && mapped !== flowDef.id) {
                        current = ASSESS_STAGE; // 异流在办批 → 待评估
                    } else {
                        const steps = legacyStateOf(row['flow']) ?? {};
                        current =
                            flowDef.steps.find((step) => steps[step.id]?.done !== true && steps[step.id]?.skipped !== true)?.id ??
                            null;
                    }
                    flowJson = JSON.stringify({ current });
                }
                await db
                    .prepare('UPDATE work_batches SET flow = ? WHERE task_id = ? AND id = ?')
                    .run(flowJson, taskId, String(row['id']));
            }
        }
        // 没被任何 task 推到的项目：默认演示规范
        if (defaultSpec !== null) {
            for (const [projectId, specId] of projectSpecById) {
                if (specId !== null) continue;
                await db.prepare('UPDATE work_projects SET work_spec_id = ? WHERE id = ?').run(defaultSpec, projectId);
            }
        }
        await db.prepare('INSERT OR REPLACE INTO work_backfill (id, at) VALUES (?, ?)').run(MARKER_ID, Date.now());
    }

    // 类型退役：有回填标记之后删 type 列（幂等；列不在就跳过；老 SQLite 不支持 DROP COLUMN 时静默保留空列）
    if (await hasTable('work_batches')) {
        const cols = (await db.prepare('PRAGMA table_info(work_batches)').all()) as Row[];
        if (cols.some((col) => col.name === 'type')) {
            try {
                await db.prepare('ALTER TABLE work_batches DROP COLUMN type').run();
            } catch {
                /* 保留空列也无碍：代码不再读写它 */
            }
        }
    }
    return result;
}
