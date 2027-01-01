// notices.ts —— 统一 notice 记录（状态箱）的读写（Work #347 u2：watch_incidents → notices）。
//
// 一条 notice = 一个「需要看见的事」：
//   · channel：watch / cost / system / sim …（watch 面的 3 kind 归 channel='watch'）
//   · condition_key 可空：有 → 状态式（扫描条件还在不在）；NULL → 一次性事件（不参与 resolved）
//   · **两个独立轴**：
//       系统轴 resolved_at —— 条件变假自动填（或模拟到期）；一次性事件永远不填
//       人轴 ack_at / ack_kind(confirmed|ignored) / ack_reason —— 已读 / 确认 / 忽略只打标，不删行
//     （用户：点击已读通知就无法找回 → 必须能找回；已确认 / 已解决都留在历史里）
//
// 现有 watch 语义不回退：条件消失自动 resolved；手动已处理=人轴 confirmed（条件仍在也不重开）；
// 忽略带 reason；ask_pending 只首次 OS 一次（notifyAskIds）；Work parked 不扫（在 wiring）。

import type { DbWriter } from '@diy-agent/sqlite'; // unit-boundary-ok: store 写口直接吃 sqlite DbWriter（同 db.ts 约定）

export type NoticeLevel = 'silent' | 'inbox' | 'os';
export type NoticeAckKind = 'confirmed' | 'ignored';
export type NoticeView = 'pending' | 'acked' | 'resolved' | 'all';
export type NoticeSubjectKind = 'chat' | 'work';

export interface NoticeRecord {
    id: string;
    channel: string;
    kind: string;
    /** 状态式条件指纹；null = 一次性事件（不参与 resolved） */
    conditionKey: string | null;
    subjectKind: NoticeSubjectKind | null;
    subjectId: string;
    workId: string | null;
    workNumber: number | null;
    projectId: string | null;
    sessionId: string | null;
    title: string;
    body: string;
    level: NoticeLevel;
    evidence: Record<string, unknown>;
    firstSeenAt: number;
    lastSeenAt: number;
    count: number;
    notifiedAt: number | null;
    /** 系统轴：条件变假（自动）或模拟到期填；一次性事件永远 null */
    resolvedAt: number | null;
    /** 人轴：已读/确认/忽略只打标，不删行 */
    ackAt: number | null;
    ackKind: NoticeAckKind | null;
    ackReason: string | null;
    updatedAt: number;
}

/** 状态式扫描的一轮 present 项（applyNotices 用） */
export interface NoticePresent {
    id: string;
    channel?: string;
    kind: string;
    /** 缺省 = id（状态式）；显式 null = 一次性（apply 不动它） */
    conditionKey?: string | null;
    subjectKind?: NoticeSubjectKind | null;
    subjectId: string;
    workId?: string | null;
    workNumber?: number | null;
    projectId?: string | null;
    sessionId?: string | null;
    title: string;
    body?: string;
    level?: NoticeLevel;
    evidence?: Record<string, unknown>;
}

export interface ApplyNoticesInput {
    at: number;
    /** 只在这一个 channel 里做 resolve / 更新（缺省 'watch'） */
    channel?: string;
    /** 本轮扫描覆盖的 kind（只在这几类里做 resolve —— 别的扫描的条目不碰） */
    kinds: readonly string[];
    /** 本轮扫描覆盖的 subject_kind（缺省 = 不限） */
    subjectKinds?: readonly NoticeSubjectKind[];
    present: readonly NoticePresent[];
}

export interface ApplyNoticesResult {
    newIds: string[];
    reopenedIds: string[];
    resolvedIds: string[];
    /** 本轮 present 里「还需首次发一次 OS 通知」的 watch ask_pending（notified_at 为空） */
    notifyAskIds: string[];
    changed: boolean;
}

export interface CreateNoticeInput {
    id: string;
    channel: string;
    kind: string;
    conditionKey?: string | null;
    subjectKind?: NoticeSubjectKind | null;
    subjectId?: string;
    workId?: string | null;
    workNumber?: number | null;
    projectId?: string | null;
    sessionId?: string | null;
    title: string;
    body?: string;
    level?: NoticeLevel;
    evidence?: Record<string, unknown>;
    at: number;
}

export interface NoticeFilter {
    view?: NoticeView;
    channel?: string;
    level?: NoticeLevel;
    /** 只看这个主体（如房间 id）；CostAlertBanner 与状态箱共用同一条 notice 用 */
    subjectId?: string;
    /** 搜索（标题 / 正文 / channel / kind / id / evidence） */
    q?: string;
    /** 分页（缺省 20；上限 500） */
    limit?: number;
    offset?: number;
}

const NOTICE_PAGE_DEFAULT = 20;
const NOTICE_PAGE_MAX = 500;

/** LIKE 转义：用户输入里的 % _ \ 按字面量匹配 */
function likeEscape(text: string): string {
    return text.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

/** 拼 where（view / channel / level / q）；列表、计数、统计共用一份判据 */
function buildNoticeWhere(
    filter: { view?: NoticeView; channel?: string; level?: NoticeLevel; q?: string; subjectId?: string },
    opts: { withView: boolean },
): { clause: string; params: string[] } {
    const where: string[] = [];
    const params: string[] = [];
    const view = filter.view ?? 'all';
    if (opts.withView) {
        if (view === 'pending') where.push('resolved_at IS NULL AND ack_at IS NULL');
        else if (view === 'acked') where.push('ack_at IS NOT NULL AND resolved_at IS NULL');
        else if (view === 'resolved') where.push('resolved_at IS NOT NULL');
    }
    if (filter.channel !== undefined && filter.channel !== '') {
        where.push('channel = ?');
        params.push(filter.channel);
    }
    if (filter.level !== undefined) {
        where.push('level = ?');
        params.push(filter.level);
    }
    if (filter.subjectId !== undefined && filter.subjectId !== '') {
        where.push('subject_id = ?');
        params.push(filter.subjectId);
    }
    const q = filter.q?.trim() ?? '';
    if (q !== '') {
        where.push(
            "(title LIKE ? ESCAPE '\\' OR body LIKE ? ESCAPE '\\' OR channel LIKE ? ESCAPE '\\' OR kind LIKE ? ESCAPE '\\' OR id LIKE ? ESCAPE '\\' OR evidence_json LIKE ? ESCAPE '\\')",
        );
        const pattern = `%${likeEscape(q)}%`;
        params.push(pattern, pattern, pattern, pattern, pattern, pattern);
    }
    return { clause: where.length === 0 ? '' : `WHERE ${where.join(' AND ')}`, params };
}

const strOrNull = (value: unknown): string | null =>
    value === null || value === undefined || value === '' ? null : String(value);
const numOrNull = (value: unknown): number | null =>
    value === null || value === undefined ? null : Number(value);

function parseEvidence(raw: unknown): Record<string, unknown> {
    if (typeof raw !== 'string' || raw === '') return {};
    try {
        const parsed: unknown = JSON.parse(raw);
        return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {};
    } catch {
        return {};
    }
}

function rowOf(row: Record<string, unknown>): NoticeRecord {
    const level: NoticeLevel =
        row['level'] === 'silent' || row['level'] === 'os' ? row['level'] : 'inbox';
    const subjectKind: NoticeSubjectKind | null =
        row['subject_kind'] === 'chat' || row['subject_kind'] === 'work' ? row['subject_kind'] : null;
    const ackKind: NoticeAckKind | null =
        row['ack_kind'] === 'confirmed' || row['ack_kind'] === 'ignored' ? row['ack_kind'] : null;
    return {
        id: String(row['id']),
        channel: String(row['channel'] ?? 'watch'),
        kind: String(row['kind'] ?? ''),
        conditionKey: strOrNull(row['condition_key']),
        subjectKind,
        subjectId: String(row['subject_id'] ?? ''),
        workId: strOrNull(row['work_id']),
        workNumber: numOrNull(row['work_number']),
        projectId: strOrNull(row['project_id']),
        sessionId: strOrNull(row['session_id']),
        title: String(row['title'] ?? ''),
        body: String(row['body'] ?? ''),
        level,
        evidence: parseEvidence(row['evidence_json']),
        firstSeenAt: Number(row['first_seen_at']),
        lastSeenAt: Number(row['last_seen_at']),
        count: Number(row['count'] ?? 1),
        notifiedAt: numOrNull(row['notified_at']),
        resolvedAt: numOrNull(row['resolved_at']),
        ackAt: numOrNull(row['ack_at']),
        ackKind,
        ackReason: strOrNull(row['ack_reason']),
        updatedAt: Number(row['updated_at']),
    };
}

const isAskPending = (channel: string, kind: string): boolean => channel === 'watch' && kind === 'ask_pending';

export function createNoticeStore(db: DbWriter) {
    const read = (id: string): NoticeRecord | undefined => {
        const row = db.prepare('SELECT * FROM notices WHERE id = ?').get(id) as Record<string, unknown> | undefined;
        return row === undefined ? undefined : rowOf(row);
    };

    const applyNotices = (input: ApplyNoticesInput): ApplyNoticesResult => {
        const { at, present } = input;
        const channel = input.channel ?? 'watch';
        const result: ApplyNoticesResult = {
            newIds: [],
            reopenedIds: [],
            resolvedIds: [],
            notifyAskIds: [],
            changed: false,
        };
        const presentIds = new Set<string>();
        for (const item of present) {
            if (presentIds.has(item.id)) continue;
            presentIds.add(item.id);
            const itemChannel = item.channel ?? channel;
            const conditionKey = item.conditionKey === undefined ? item.id : item.conditionKey;
            const evidenceJson = JSON.stringify(item.evidence ?? {});
            const body = item.body ?? '';
            const level: NoticeLevel = item.level ?? 'inbox';
            const existing = read(item.id);
            if (existing === undefined) {
                db.prepare(
                    'INSERT INTO notices (id, channel, kind, condition_key, subject_kind, subject_id, work_id, work_number, project_id, session_id, title, body, level, evidence_json, first_seen_at, last_seen_at, count, updated_at) ' +
                        'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)',
                ).run(
                    item.id,
                    itemChannel,
                    item.kind,
                    conditionKey,
                    item.subjectKind ?? null,
                    item.subjectId ?? '',
                    item.workId ?? null,
                    item.workNumber ?? null,
                    item.projectId ?? null,
                    item.sessionId ?? null,
                    item.title,
                    body,
                    level,
                    evidenceJson,
                    at,
                    at,
                    at,
                );
                result.newIds.push(item.id);
                result.changed = true;
                if (isAskPending(itemChannel, item.kind)) result.notifyAskIds.push(item.id);
                continue;
            }
            const reopen = existing.resolvedAt !== null;
            if (reopen) {
                // 条件消失后自动 resolved 的，现在又冒出来：系统轴重开（人轴 ack 独立保留不碰）
                db.prepare(
                    'UPDATE notices SET channel = ?, kind = ?, condition_key = ?, subject_kind = ?, subject_id = ?, work_id = ?, work_number = ?, project_id = ?, session_id = ?, title = ?, body = ?, level = ?, evidence_json = ?, ' +
                        'first_seen_at = ?, last_seen_at = ?, count = 1, notified_at = NULL, resolved_at = NULL, updated_at = ? WHERE id = ?',
                ).run(
                    itemChannel,
                    item.kind,
                    conditionKey,
                    item.subjectKind ?? existing.subjectKind,
                    item.subjectId ?? existing.subjectId,
                    item.workId ?? null,
                    item.workNumber ?? existing.workNumber,
                    item.projectId ?? existing.projectId,
                    item.sessionId ?? existing.sessionId,
                    item.title,
                    body,
                    level,
                    evidenceJson,
                    at,
                    at,
                    at,
                    item.id,
                );
                result.reopenedIds.push(item.id);
                result.changed = true;
                if (isAskPending(itemChannel, item.kind)) result.notifyAskIds.push(item.id);
                continue;
            }
            // 未 resolved：同 id 只更新（人轴 ack 字段一概不碰 —— 已确认/已忽略不会被下轮扫掉）
            db.prepare(
                'UPDATE notices SET channel = ?, kind = ?, condition_key = ?, subject_kind = ?, subject_id = ?, work_id = ?, work_number = ?, project_id = ?, session_id = ?, title = ?, body = ?, level = ?, evidence_json = ?, last_seen_at = ?, count = count + 1, updated_at = ? WHERE id = ?',
            ).run(
                itemChannel,
                item.kind,
                conditionKey,
                item.subjectKind ?? existing.subjectKind,
                item.subjectId ?? existing.subjectId,
                item.workId ?? null,
                item.workNumber ?? existing.workNumber,
                item.projectId ?? existing.projectId,
                item.sessionId ?? existing.sessionId,
                item.title,
                body,
                level,
                evidenceJson,
                at,
                at,
                item.id,
            );
            result.changed = true;
            if (isAskPending(itemChannel, item.kind) && existing.notifiedAt === null) {
                result.notifyAskIds.push(item.id);
            }
        }

        // resolve（系统轴）：本 channel / kind / subject_kind 范围内、未 resolved、condition_key 非空、
        // 这一轮不在 present 里的 → resolved_at = at（人轴 ack 不动）
        if (input.kinds.length > 0) {
            const placeholders = input.kinds.map(() => '?').join(', ');
            const subjects = input.subjectKinds ?? [];
            const subjectClause =
                subjects.length === 0 ? '' : ` AND subject_kind IN (${subjects.map(() => '?').join(', ')})`;
            const rows = db
                .prepare(
                    `SELECT * FROM notices WHERE resolved_at IS NULL AND condition_key IS NOT NULL AND channel = ? AND kind IN (${placeholders})${subjectClause}`,
                )
                .all(channel, ...input.kinds, ...subjects) as Array<Record<string, unknown>>;
            for (const row of rows) {
                const record = rowOf(row);
                if (presentIds.has(record.id)) continue;
                db.prepare('UPDATE notices SET resolved_at = ?, updated_at = ? WHERE id = ?').run(
                    at,
                    at,
                    record.id,
                );
                result.resolvedIds.push(record.id);
                result.changed = true;
            }
        }
        return result;
    };

    const createNotice = (input: CreateNoticeInput): NoticeRecord => {
        const at = input.at;
        db.prepare(
            'INSERT INTO notices (id, channel, kind, condition_key, subject_kind, subject_id, work_id, work_number, project_id, session_id, title, body, level, evidence_json, first_seen_at, last_seen_at, count, updated_at) ' +
                'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)',
        ).run(
            input.id,
            input.channel,
            input.kind,
            input.conditionKey ?? null,
            input.subjectKind ?? null,
            input.subjectId ?? '',
            input.workId ?? null,
            input.workNumber ?? null,
            input.projectId ?? null,
            input.sessionId ?? null,
            input.title,
            input.body ?? '',
            input.level ?? 'inbox',
            JSON.stringify(input.evidence ?? {}),
            at,
            at,
            at,
        );
        const created = read(input.id);
        if (created === undefined) throw new Error(`notice 写入后读不到：${input.id}`);
        return created;
    };

    const listNotices = (filter: NoticeFilter = {}): NoticeRecord[] => {
        const { clause, params } = buildNoticeWhere(filter, { withView: true });
        const limit = Math.min(NOTICE_PAGE_MAX, Math.max(1, Math.floor(filter.limit ?? NOTICE_PAGE_DEFAULT)));
        const offset = Math.max(0, Math.floor(filter.offset ?? 0));
        const rows = db
            .prepare(
                `SELECT * FROM notices ${clause} ORDER BY CASE WHEN resolved_at IS NULL AND ack_at IS NULL THEN 0 WHEN resolved_at IS NULL THEN 1 ELSE 2 END, last_seen_at DESC LIMIT ? OFFSET ?`,
            )
            .all(...params, limit, offset) as Array<Record<string, unknown>>;
        return rows.map(rowOf);
    };

    /** 符合过滤条件的总数（分页加载更多用；同 listNotices 的 where，不截 limit） */
    const countNotices = (
        filter: { view?: NoticeView; channel?: string; level?: NoticeLevel; q?: string; subjectId?: string } = {},
    ): number => {
        const { clause, params } = buildNoticeWhere(filter, { withView: true });
        const row = db.prepare(`SELECT COUNT(*) AS n FROM notices ${clause}`).get(...params) as
            | { n?: unknown }
            | undefined;
        return Number(row?.n ?? 0);
    };

    /** 状态箱计数（tab 计数 + 按 channel 分组 + 静默排除的 pendingVisible）；可按 channel/level/q 收窄 */
    const noticeStats = (
        filter: { channel?: string; level?: NoticeLevel; q?: string } = {},
    ): {
        pending: number;
        pendingVisible: number;
        acked: number;
        resolved: number;
        byChannel: Record<string, { pending: number; acked: number; resolved: number }>;
    } => {
        const { clause, params } = buildNoticeWhere(filter, { withView: false });
        const rows = db
            .prepare(
                `SELECT channel,
                    SUM(CASE WHEN resolved_at IS NULL AND ack_at IS NULL THEN 1 ELSE 0 END) AS pending,
                    SUM(CASE WHEN resolved_at IS NULL AND ack_at IS NULL AND level <> 'silent' THEN 1 ELSE 0 END) AS pending_visible,
                    SUM(CASE WHEN resolved_at IS NULL AND ack_at IS NOT NULL THEN 1 ELSE 0 END) AS acked,
                    SUM(CASE WHEN resolved_at IS NOT NULL THEN 1 ELSE 0 END) AS resolved
                 FROM notices ${clause} GROUP BY channel`,
            )
            .all(...params) as Array<Record<string, unknown>>;
        const stats = {
            pending: 0,
            pendingVisible: 0,
            acked: 0,
            resolved: 0,
            byChannel: {} as Record<string, { pending: number; acked: number; resolved: number }>,
        };
        for (const row of rows) {
            const channel = String(row['channel'] ?? '');
            const pending = Number(row['pending'] ?? 0);
            const pendingVisible = Number(row['pending_visible'] ?? 0);
            const acked = Number(row['acked'] ?? 0);
            const resolved = Number(row['resolved'] ?? 0);
            stats.pending += pending;
            stats.pendingVisible += pendingVisible;
            stats.acked += acked;
            stats.resolved += resolved;
            stats.byChannel[channel] = { pending, acked, resolved };
        }
        return stats;
    };

    /** 人轴：已读/确认（confirmed）或忽略（ignored + reason）—— 只打标，不删行；系统轴 resolved_at 不碰 */
    const ackNotice = (input: {
        id: string;
        kind: NoticeAckKind;
        reason?: string;
        at: number;
    }): NoticeRecord | undefined => {
        const existing = read(input.id);
        if (existing === undefined) return undefined;
        db.prepare(
            'UPDATE notices SET ack_at = ?, ack_kind = ?, ack_reason = ?, updated_at = ? WHERE id = ?',
        ).run(
            input.at,
            input.kind,
            input.kind === 'ignored' ? (input.reason ?? null) : null,
            input.at,
            input.id,
        );
        return read(input.id);
    };

    /** 取消人轴标记（已确认 / 已忽略 → 回到未确认；系统轴 resolved 不碰） */
    const unackNotice = (input: { id: string; at: number }): NoticeRecord | undefined => {
        const existing = read(input.id);
        if (existing === undefined) return undefined;
        db.prepare(
            'UPDATE notices SET ack_at = NULL, ack_kind = NULL, ack_reason = NULL, updated_at = ? WHERE id = ?',
        ).run(input.at, input.id);
        return read(input.id);
    };

    const markNoticeNotified = (id: string, at: number): void => {
        db.prepare('UPDATE notices SET notified_at = ?, updated_at = ? WHERE id = ?').run(at, at, id);
    };

    /** 手动/到期 resolve（只对状态式 condition_key 非空生效）；返回是否真的改了 */
    const resolveNotice = (id: string, at: number): boolean => {
        const existing = read(id);
        if (existing === undefined) return false;
        if (existing.conditionKey === null || existing.resolvedAt !== null) return false;
        db.prepare('UPDATE notices SET resolved_at = ?, updated_at = ? WHERE id = ?').run(at, at, id);
        return true;
    };

    /** 扫到期（evidence_json.expiresAt <= now）的状态式 notice → resolved_at=now；返回 id 列表 */
    const sweepDueNotices = (now: number): string[] => {
        const rows = db
            .prepare(
                "SELECT id FROM notices WHERE resolved_at IS NULL AND condition_key IS NOT NULL AND json_extract(evidence_json, '$.expiresAt') IS NOT NULL AND CAST(json_extract(evidence_json, '$.expiresAt') AS INTEGER) <= ?",
            )
            .all(now) as Array<{ id?: unknown }>;
        const due: string[] = [];
        for (const row of rows) {
            const id = String(row.id ?? '');
            if (id === '') continue;
            db.prepare('UPDATE notices SET resolved_at = ?, updated_at = ? WHERE id = ? AND resolved_at IS NULL').run(
                now,
                now,
                id,
            );
            due.push(id);
        }
        return due;
    };

    return {
        applyNotices,
        createNotice,
        listNotices,
        countNotices,
        noticeStats,
        ackNotice,
        unackNotice,
        markNoticeNotified,
        resolveNotice,
        sweepDueNotices,
        noticeOf: read,
    };
}

export type NoticeStore = ReturnType<typeof createNoticeStore>;
