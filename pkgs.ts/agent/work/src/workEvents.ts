// workEvents.ts —— Work 事件（`work_events`）：一个 Work 历经的关键节点变化事实（append-only）。
//
// 2026-12-30 Work #281（Work 模型收敛）：没有「委派」这回事 —— 执行者（worker）是 Work 的属性（1:1），
// 原来散在三处的历史（worker 租约 / 委派回执 / 工作流阶段事件）统一成这一张表：
//   · 执行者（2026-12-30 执行者建模 v3 / Work #305）：只写 `executor_changed`（data: from / to / reason）；
//     旧 `worker_assigned` / `worker_released` / `worker_expired` / `worker_revoked` 不迁移、读侧别名兼容
//     （见 `isExecutorEventKind`）
//   · 评审 / 回执：`review-request` / `blocked` / `settled` / `failed` / `stopped` / `merged` /
//     `review-approved` / `reject` / `merge-authorized` / `reclaimed`
//   · 工作流：`flow.advance` / `flow.skip` / `flow.reject` / `flow.assess` / `flow.switch`（前缀 `flow.`）
//
// 约束：
//   · 只追加；`event_id` 非空时唯一（幂等键；flow 事件没有幂等键 → NULL，SQLite 唯一索引允许多个 NULL）。
//   · 当前态（执行者是谁 / review_state / flow 游标）都在 `work_works` 行上；事件是历史，不是读当前态的唯一入口。
//   · `review_state` 的投影缓存与事件同事务更新（由调用方传 `reviewState`）。

import type { DbWriter } from '@diy-agent/sqlite';
import type { FlowEventRecord } from '@diy-agent/protocol';

/** 旧版执行者生命周期事件（不迁移；读侧按 executor_changed 别名兼容） */
export const LEGACY_EXECUTOR_EVENT_KINDS = ['worker_assigned', 'worker_released', 'worker_expired', 'worker_revoked'] as const;

/** 这个事件是不是「换执行者」（新 kind executor_changed + 旧 kind 读侧别名） */
export function isExecutorEventKind(kind: string): boolean {
    return kind === 'executor_changed' || (LEGACY_EXECUTOR_EVENT_KINDS as readonly string[]).includes(kind);
}

/** Work 级评审态（当前值的投影缓存；`review_state` 列） */
export type WorkReviewState = 'not_requested' | 'pending' | 'approved' | 'rejected' | 'merged' | 'abandoned';

export const WORK_REVIEW_STATES: readonly WorkReviewState[] = [
    'not_requested',
    'pending',
    'approved',
    'rejected',
    'merged',
    'abandoned',
];

export interface WorkEventRecord {
    /**
     * **全局 #seq**（`work_events` 整表的 AUTOINCREMENT 主键，所有 Work 共用一条序列）。
     * 2026-12-31 Work #304 u5：它不是「这个 Work 的第几条事件」—— 两个 Work 的 seq 会差很远，
     * 拿它当条数 / 本 Work 编号会错。只用做同一查询内的排序与增量游标（`sinceSeq`）。
     */
    seq: number;
    /** 幂等键（回执 / 指令 / worker 事件有；flow 事件为 null） */
    eventId: string | null;
    workId: string;
    kind: string;
    /** 谁做的（bot id / 'human' / 'system'） */
    actor: string | null;
    /** 第几次执行（= 该次 worker 的 fencing token；flow 事件为 0） */
    attempt: number;
    workitemId: string | null;
    /** 关联的动态步骤（work_steps.id；2026-12-30 Work #283） */
    stepId: string | null;
    replyTo: string | null;
    artifactVersion: number | null;
    at: number;
    data: Record<string, unknown> | null;
}

export interface WorkEventInput {
    eventId?: string | null;
    workId: string;
    kind: string;
    actor?: string | null;
    attempt?: number;
    workitemId?: string | null;
    /** 关联的动态步骤（work_steps.id） */
    stepId?: string | null;
    replyTo?: string | null;
    artifactVersion?: number | null;
    at: number;
    data?: Record<string, unknown> | null;
    /** 本次事件要同事务落到的下一个评审态（created=false 时不改） */
    reviewState?: WorkReviewState;
}

export interface WorkEventFilter {
    workId?: string;
    kinds?: readonly string[];
    /** 只看某个 step 的事件 */
    stepId?: string;
    /** 只取 seq > sinceSeq 的（inbox 增量；seq 是整表自增的**全局 #seq**，不是本 Work 条数） */
    sinceSeq?: number;
    limit?: number;
}

function parseData(value: unknown): Record<string, unknown> | null {
    if (typeof value !== 'string' || value === '') return null;
    try {
        const parsed: unknown = JSON.parse(value);
        return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
            ? (parsed as Record<string, unknown>)
            : null;
    } catch {
        return null;
    }
}

function textOf(value: unknown): string | null {
    return value === null || value === undefined || value === '' ? null : String(value);
}

export function readWorkEventRow(row: Record<string, unknown>): WorkEventRecord {
    return {
        seq: Number(row['seq']),
        eventId: textOf(row['event_id']),
        workId: String(row['work_id']),
        kind: String(row['kind']),
        actor: textOf(row['actor']),
        attempt: Number(row['attempt'] ?? 0),
        workitemId: textOf(row['workitem_id']),
        stepId: textOf(row['step_id']),
        replyTo: textOf(row['reply_to']),
        artifactVersion:
            row['artifact_version'] === null || row['artifact_version'] === undefined
                ? null
                : Number(row['artifact_version']),
        at: Number(row['at']),
        data: parseData(row['data']),
    };
}

function eventIdOfDb(row: Record<string, unknown>): string | null {
    return textOf(row['event_id']);
}

/** 追加一条事件；`eventId` 冲突时返回已存在那行（created=false），不改评审态 */
export function appendWorkEventRow(db: DbWriter, input: WorkEventInput): { row: WorkEventRecord; created: boolean } {
    const data = input.data === undefined || input.data === null ? null : JSON.stringify(input.data);
    const eventId = input.eventId ?? null;
    const result = db
        .prepare(
            'INSERT OR IGNORE INTO work_events ' +
                '(event_id, work_id, kind, actor, attempt, workitem_id, step_id, reply_to, artifact_version, at, data) ' +
                'VALUES (?,?,?,?,?,?,?,?,?,?,?)',
        )
        .run(
            eventId,
            input.workId,
            input.kind,
            input.actor ?? null,
            input.attempt ?? 0,
            input.workitemId ?? null,
            input.stepId ?? null,
            input.replyTo ?? null,
            input.artifactVersion ?? null,
            input.at,
            data,
        );
    if (Number(result.changes) === 0) {
        if (eventId === null) throw new Error(`work_events 写入失败（无 eventId）：${input.kind}`);
        const existing = db.prepare('SELECT * FROM work_events WHERE event_id = ?').get(eventId) as
            | Record<string, unknown>
            | undefined;
        if (existing === undefined) throw new Error(`work_events 事件已存在但查不到：${eventId}`);
        return { row: readWorkEventRow(existing), created: false };
    }
    if (input.reviewState !== undefined) {
        db.prepare(
            'UPDATE work_works SET review_state = ?, review_revision = review_revision + 1, updated_at = ? WHERE id = ?',
        ).run(input.reviewState, input.at, input.workId);
    }
    if (eventId !== null) {
        const inserted = db.prepare('SELECT * FROM work_events WHERE event_id = ?').get(eventId) as
            | Record<string, unknown>
            | undefined;
        if (inserted === undefined) throw new Error(`work_events 刚写入却查不到：${eventId}`);
        return { row: readWorkEventRow(inserted), created: true };
    }
    const rowId = Number(result.lastInsertRowid);
    const inserted = db.prepare('SELECT * FROM work_events WHERE seq = ?').get(rowId) as
        | Record<string, unknown>
        | undefined;
    if (inserted === undefined) throw new Error('work_events 刚写入却查不到');
    return { row: readWorkEventRow(inserted), created: true };
}

export function listWorkEventRows(db: DbWriter, filter: WorkEventFilter = {}): WorkEventRecord[] {
    const where: string[] = [];
    const args: Array<string | number> = [];
    if (filter.workId !== undefined) {
        where.push('work_id = ?');
        args.push(filter.workId);
    }
    if (filter.kinds !== undefined && filter.kinds.length > 0) {
        where.push(`kind IN (${filter.kinds.map(() => '?').join(',')})`);
        args.push(...filter.kinds);
    }
    if (filter.stepId !== undefined) {
        where.push('step_id = ?');
        args.push(filter.stepId);
    }
    if (filter.sinceSeq !== undefined) {
        where.push('seq > ?');
        args.push(filter.sinceSeq);
    }
    const sql =
        'SELECT * FROM work_events' +
        (where.length === 0 ? '' : ` WHERE ${where.join(' AND ')}`) +
        ' ORDER BY seq ASC' +
        (filter.limit !== undefined ? ` LIMIT ${String(Math.max(0, Math.floor(filter.limit)))}` : '');
    const rows = db.prepare(sql).all(...args) as Array<Record<string, unknown>>;
    return rows.map(readWorkEventRow);
}

/**
 * 该 Work 的全部事件（按 seq 正序）。
 * ⚠ seq 是 `work_events` 整表的**全局 #seq**（AUTOINCREMENT），不是这个 Work 的条数/编号。
 */
export function listWorkEventsOf(db: DbWriter, workId: string): WorkEventRecord[] {
    return listWorkEventRows(db, { workId });
}

/** 按 eventId 查（幂等 / 继承版本用） */
export function workEventById(db: DbWriter, eventId: string): WorkEventRecord | undefined {
    const row = db.prepare('SELECT * FROM work_events WHERE event_id = ?').get(eventId) as
        | Record<string, unknown>
        | undefined;
    return row === undefined ? undefined : readWorkEventRow(row);
}

export function eventIdOf(row: Record<string, unknown>): string | null {
    return eventIdOfDb(row);
}

// ── 工作流事件（flow.*）：与 Work 事件同一张表 ─────────────────────────────

const FLOW_EVENT_PREFIX = 'flow.';

/** 追加一条工作流阶段事件（无幂等键 → event_id NULL） */
export function appendFlowEventRow(db: DbWriter, event: FlowEventRecord): void {
    appendWorkEventRow(db, {
        eventId: null,
        workId: event.workId,
        kind: `${FLOW_EVENT_PREFIX}${event.kind}`,
        actor: event.by,
        attempt: 0,
        at: event.at,
        data: {
            from: event.from,
            to: event.to,
            flowId: event.flowId,
            ...(event.reason === undefined ? {} : { reason: event.reason }),
        },
    });
}

/** 某个 Work 的工作流事件（按时间正序；映射回 FlowEventRecord） */
export function listFlowEventRows(db: DbWriter, workId: string): FlowEventRecord[] {
    const rows = db
        .prepare("SELECT * FROM work_events WHERE work_id = ? AND kind LIKE 'flow.%' ORDER BY seq ASC")
        .all(workId) as Array<Record<string, unknown>>;
    return rows.map((row): FlowEventRecord => {
        const event = readWorkEventRow(row);
        const data = event.data ?? {};
        const from = data['from'];
        const to = data['to'];
        const reason = data['reason'];
        return {
            workId: event.workId,
            at: event.at,
            kind: event.kind.slice(FLOW_EVENT_PREFIX.length) as FlowEventRecord['kind'],
            from: typeof from === 'string' ? from : null,
            to: typeof to === 'string' ? to : null,
            flowId: typeof data['flowId'] === 'string' ? data['flowId'] : '',
            by: (event.actor ?? 'system') as FlowEventRecord['by'],
            ...(typeof reason === 'string' && reason !== '' ? { reason } : {}),
        };
    });
}
