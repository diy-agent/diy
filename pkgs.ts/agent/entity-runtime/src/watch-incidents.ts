// watch-incidents.ts —— 状态式收件箱（watch_incidents 表）的读写（Work #347 u1 · lab 原型）。
//
// 一份收件箱 = 一串「当前仍成立的问题」：一条 = 一个 fingerprint（kind + subject，**不含阈值**）。
// 扫描每轮 apply 一次：present 里的 upsert（同 fingerprint 只更新 last_seen / evidence / count），
// 上一轮 open、这一轮不在 present 里的 → resolved。用户可忽略（ignored + reason，不再打扰） /
// 已处理（resolved） / 恢复（open）。
//
// 决策（2027-01-01 用户）：状态式、不是消息流；不要未读/已读计数；不做 severity / flapping / dry-run。
// 本模块只碰库（纯数据），不认 alert / 通知（那在组合根 watch-wiring）。

import type { DbWriter } from '@diy-agent/sqlite'; // unit-boundary-ok: store 写口直接吃 sqlite DbWriter（同 db.ts 约定）

export type WatchIncidentKind = 'stalled' | 'ask_pending' | 'ready';
export type WatchIncidentStatus = 'open' | 'resolved' | 'ignored';
export type WatchSubjectKind = 'chat' | 'work';

export interface WatchIncidentRecord {
    /** 身份指纹：`<kind>:<subject_kind>:<subject_id>`（不含阈值） */
    fingerprint: string;
    kind: WatchIncidentKind;
    subjectKind: WatchSubjectKind;
    subjectId: string;
    workId: string | null;
    workNumber: number | null;
    projectId: string | null;
    sessionId: string | null;
    title: string;
    evidence: Record<string, unknown>;
    status: WatchIncidentStatus;
    ignoreReason: string | null;
    firstSeenAt: number;
    lastSeenAt: number;
    count: number;
    notifiedAt: number | null;
    resolvedAt: number | null;
    ignoredAt: number | null;
    updatedAt: number;
}

/** 这一轮扫描看到的一条（present 列表项） */
export interface WatchIncidentPresent {
    fingerprint: string;
    kind: WatchIncidentKind;
    subjectKind: WatchSubjectKind;
    subjectId: string;
    workId?: string | null;
    workNumber?: number | null;
    projectId?: string | null;
    sessionId?: string | null;
    title: string;
    evidence?: Record<string, unknown>;
}

export interface ApplyWatchIncidentsInput {
    at: number;
    /** 本轮扫描覆盖的 kind（只在这几类里做 resolve —— 别的 watcher 的条目不碰） */
    kinds: readonly WatchIncidentKind[];
    /** 本轮扫描覆盖的 subject_kind（缺省 = 不限；agent 面 stalled 只resolve chat，不碰 work 的 stalled） */
    subjectKinds?: readonly WatchSubjectKind[];
    present: readonly WatchIncidentPresent[];
}

export interface ApplyWatchIncidentsResult {
    /** 这一轮新开的（第一次出现） */
    newFingerprints: string[];
    /** 之前 resolved 又冒出来的（重开） */
    reopenedFingerprints: string[];
    /** 条件消失被自动 resolved 的 */
    resolvedFingerprints: string[];
    /** 本轮 present 里「还需首次发一次 OS 通知」的 ask_pending（notified_at 为空） */
    notifyAskFingerprints: string[];
    /** 本轮真的写了库（有新增 / 变化） */
    changed: boolean;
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

function rowOf(row: Record<string, unknown>): WatchIncidentRecord {
    const kind = row['kind'] === 'ask_pending' || row['kind'] === 'ready' ? row['kind'] : 'stalled';
    const status =
        row['status'] === 'resolved' || row['status'] === 'ignored' ? row['status'] : 'open';
    return {
        fingerprint: String(row['fingerprint']),
        kind,
        subjectKind: row['subject_kind'] === 'work' ? 'work' : 'chat',
        subjectId: String(row['subject_id']),
        workId: strOrNull(row['work_id']),
        workNumber: numOrNull(row['work_number']),
        projectId: strOrNull(row['project_id']),
        sessionId: strOrNull(row['session_id']),
        title: String(row['title'] ?? ''),
        evidence: parseEvidence(row['evidence_json']),
        status,
        ignoreReason: strOrNull(row['ignore_reason']),
        firstSeenAt: Number(row['first_seen_at']),
        lastSeenAt: Number(row['last_seen_at']),
        count: Number(row['count'] ?? 1),
        notifiedAt: numOrNull(row['notified_at']),
        resolvedAt: numOrNull(row['resolved_at']),
        ignoredAt: numOrNull(row['ignored_at']),
        updatedAt: Number(row['updated_at']),
    };
}

export function createWatchIncidentStore(db: DbWriter) {
    const read = (fingerprint: string): WatchIncidentRecord | undefined => {
        const row = db.prepare('SELECT * FROM watch_incidents WHERE fingerprint = ?').get(fingerprint) as
            | Record<string, unknown>
            | undefined;
        return row === undefined ? undefined : rowOf(row);
    };

    const applyWatchIncidents = (input: ApplyWatchIncidentsInput): ApplyWatchIncidentsResult => {
        const { at, kinds, present } = input;
        const result: ApplyWatchIncidentsResult = {
            newFingerprints: [],
            reopenedFingerprints: [],
            resolvedFingerprints: [],
            notifyAskFingerprints: [],
            changed: false,
        };
        const presentFingerprints = new Set<string>();
        for (const item of present) {
            if (presentFingerprints.has(item.fingerprint)) continue;
            presentFingerprints.add(item.fingerprint);
            const evidenceJson = JSON.stringify(item.evidence ?? {});
            const existing = read(item.fingerprint);
            if (existing === undefined) {
                db.prepare(
                    'INSERT INTO watch_incidents (fingerprint, kind, subject_kind, subject_id, work_id, work_number, project_id, session_id, title, evidence_json, status, first_seen_at, last_seen_at, count, updated_at) ' +
                        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, 1, ?)",
                ).run(
                    item.fingerprint,
                    item.kind,
                    item.subjectKind,
                    item.subjectId,
                    item.workId ?? null,
                    item.workNumber ?? null,
                    item.projectId ?? null,
                    item.sessionId ?? null,
                    item.title,
                    evidenceJson,
                    at,
                    at,
                    at,
                );
                result.newFingerprints.push(item.fingerprint);
                result.changed = true;
                if (item.kind === 'ask_pending') result.notifyAskFingerprints.push(item.fingerprint);
                continue;
            }
            if (existing.status === 'resolved') {
                // 人手动标过「已处理」（ignore_reason='handled'）：条件还在也不重开，不再打扰
                // （等用户点「恢复」或条件消失后再谈；Work #347 u1 回归：resolve 后又被下轮扫回 open）
                if (existing.ignoreReason === 'handled') {
                    db.prepare(
                        'UPDATE watch_incidents SET title = ?, evidence_json = ?, work_id = ?, work_number = ?, project_id = ?, session_id = ?, last_seen_at = ?, updated_at = ? WHERE fingerprint = ?',
                    ).run(
                        item.title,
                        evidenceJson,
                        item.workId ?? null,
                        item.workNumber ?? null,
                        item.projectId ?? null,
                        item.sessionId ?? null,
                        at,
                        at,
                        item.fingerprint,
                    );
                    result.changed = true;
                    continue;
                }
                // 条件消失后自动 resolved 的，现在又冒出来：算新的一次（重开）
                db.prepare(
                    'UPDATE watch_incidents SET status = ?, title = ?, evidence_json = ?, work_id = ?, work_number = ?, project_id = ?, session_id = ?, ' +
                        'first_seen_at = ?, last_seen_at = ?, count = 1, notified_at = NULL, resolved_at = NULL, ignored_at = NULL, ignore_reason = NULL, updated_at = ? ' +
                        'WHERE fingerprint = ?',
                ).run(
                    'open',
                    item.title,
                    evidenceJson,
                    item.workId ?? null,
                    item.workNumber ?? null,
                    item.projectId ?? null,
                    item.sessionId ?? null,
                    at,
                    at,
                    at,
                    item.fingerprint,
                );
                result.reopenedFingerprints.push(item.fingerprint);
                result.changed = true;
                if (item.kind === 'ask_pending') result.notifyAskFingerprints.push(item.fingerprint);
                continue;
            }
            if (existing.status === 'ignored') {
                // 用户已经忽略：还在就只更新 last_seen / evidence，不重开、不再通知
                db.prepare(
                    'UPDATE watch_incidents SET title = ?, evidence_json = ?, work_id = ?, work_number = ?, project_id = ?, session_id = ?, last_seen_at = ?, updated_at = ? WHERE fingerprint = ?',
                ).run(
                    item.title,
                    evidenceJson,
                    item.workId ?? null,
                    item.workNumber ?? null,
                    item.projectId ?? null,
                    item.sessionId ?? null,
                    at,
                    at,
                    item.fingerprint,
                );
                result.changed = true;
                continue;
            }
            // open：同 fingerprint 只更新
            db.prepare(
                'UPDATE watch_incidents SET title = ?, evidence_json = ?, work_id = ?, work_number = ?, project_id = ?, session_id = ?, last_seen_at = ?, count = count + 1, updated_at = ? WHERE fingerprint = ?',
            ).run(
                item.title,
                evidenceJson,
                item.workId ?? null,
                item.workNumber ?? null,
                item.projectId ?? null,
                item.sessionId ?? null,
                at,
                at,
                item.fingerprint,
            );
            if (existing.notifiedAt === null && item.kind === 'ask_pending') {
                result.notifyAskFingerprints.push(item.fingerprint);
            }
        }

        // resolve：本轮 kind / subject_kind 范围内、上一轮 open、这一轮不在 present 里的 → resolved
        if (kinds.length > 0) {
            const placeholders = kinds.map(() => '?').join(', ');
            const subjects = input.subjectKinds ?? [];
            const subjectClause = subjects.length === 0 ? '' : ` AND subject_kind IN (${subjects.map(() => '?').join(', ')})`;
            const rows = db
                .prepare(
                    `SELECT * FROM watch_incidents WHERE status = 'open' AND kind IN (${placeholders})${subjectClause}`,
                )
                .all(...kinds, ...subjects) as Array<Record<string, unknown>>;
            for (const row of rows) {
                const record = rowOf(row);
                if (presentFingerprints.has(record.fingerprint)) continue;
                db.prepare(
                    "UPDATE watch_incidents SET status = 'resolved', resolved_at = ?, updated_at = ? WHERE fingerprint = ?",
                ).run(at, at, record.fingerprint);
                result.resolvedFingerprints.push(record.fingerprint);
                result.changed = true;
            }
        }
        return result;
    };

    const listWatchIncidents = (
        filter: { status?: 'open' | 'resolved' | 'ignored' | 'all'; kind?: WatchIncidentKind } = {},
    ): WatchIncidentRecord[] => {
        const where: string[] = [];
        const params: Array<string> = [];
        if (filter.status !== undefined && filter.status !== 'all') {
            where.push('status = ?');
            params.push(filter.status);
        }
        if (filter.kind !== undefined) {
            where.push('kind = ?');
            params.push(filter.kind);
        }
        const clause = where.length === 0 ? '' : `WHERE ${where.join(' AND ')}`;
        // open 在前；同类里最近看到的在前
        const rows = db
            .prepare(
                `SELECT * FROM watch_incidents ${clause} ORDER BY CASE status WHEN 'open' THEN 0 WHEN 'ignored' THEN 1 ELSE 2 END, last_seen_at DESC`,
            )
            .all(...params) as Array<Record<string, unknown>>;
        return rows.map(rowOf);
    };

    const setWatchIncidentStatus = (input: {
        fingerprint: string;
        status: WatchIncidentStatus;
        reason?: string;
        at: number;
    }): WatchIncidentRecord | undefined => {
        const existing = read(input.fingerprint);
        if (existing === undefined) return undefined;
        if (input.status === 'ignored') {
            db.prepare(
                "UPDATE watch_incidents SET status = 'ignored', ignore_reason = ?, ignored_at = ?, resolved_at = NULL, updated_at = ? WHERE fingerprint = ?",
            ).run(input.reason ?? null, input.at, input.at, input.fingerprint);
        } else if (input.status === 'resolved') {
            // 手动「已处理」：ignore_reason 盖 handled —— 条件仍在也不重开（区别于自动 resolved）
            db.prepare(
                "UPDATE watch_incidents SET status = 'resolved', resolved_at = ?, ignore_reason = 'handled', ignored_at = NULL, updated_at = ? WHERE fingerprint = ?",
            ).run(input.at, input.at, input.fingerprint);
        } else {
            db.prepare(
                "UPDATE watch_incidents SET status = 'open', resolved_at = NULL, ignored_at = NULL, ignore_reason = NULL, updated_at = ? WHERE fingerprint = ?",
            ).run(input.at, input.fingerprint);
        }
        return read(input.fingerprint);
    };

    const markWatchIncidentNotified = (fingerprint: string, at: number): void => {
        db.prepare('UPDATE watch_incidents SET notified_at = ?, updated_at = ? WHERE fingerprint = ?').run(
            at,
            at,
            fingerprint,
        );
    };

    return {
        applyWatchIncidents,
        listWatchIncidents,
        setWatchIncidentStatus,
        markWatchIncidentNotified,
        watchIncidentOf: read,
    };
}

export type WatchIncidentStore = ReturnType<typeof createWatchIncidentStore>;
