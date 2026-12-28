import type { Migration, MigrationRuntime } from './types.js';

/**
 * 遗留数据重构（2026-12-28，批 15 / u52；设计 docs/plans/2026-12-28-legacy-data-migration.md）。
 *
 * 批（work_batches）已在 151 退役、租约已在 152 改为 Work 级（删 work_worker_leases.workitem_id）——
 * 本迁移（153）按现状实现：
 *   1. 旧子 Work（delegates 边）→ 父 Work 的一条代表 WorkItem；子 Work 的 WorkItem 迁到父 Work
 *      重新编号（标题带 `[原 #CN]`）；journal / artifacts 的 chat_id 改父、workitem_id 映射到新
 *      WorkItem（空/未知 → 子代表条目）；artifacts 撞 UNIQUE(chat_id,url) 合并存活；删边与子行。
 *   2. 旧 task bot（type='task'）→ worker bot（同 id、type/origin='worker'、deleted_at=NULL、
 *      parent_bot_id = 任务 owner_bot_id、instructions/color 换成 worker 出厂值）；孤儿 bot 删除。
 *   3. 每个旧 task bot 造一条历史租约（Work 级、无 workitem_id；status='released'，id=`wl-legacy-<taskId>`）：
 *      子 Work 的会话 work_id=父 Work；普通 Work 的会话 work_id=该 Work；session_id=原 task id；
 *      fencing token 按 Work 递增（连同 lease:<workId> 计数器）；chat_entries / agent_session_messages 原地不动。
 *   4. 迁移后仍无任何 WorkItem 的 Work → 补一条代表 WorkItem。
 *   5. 旧字段 / 旧形态清理：pinned_at 清空；legacy delegation 挂历史租约 + 补 parent_workitem_id；
 *      parent_batch_id/child_batch_id 清空；不可达的孤儿 artifacts 删除。
 *   6. 缺的字段补值：所有空 deliverable/receipt 写历史回填说明；空 assignee_bot_id 回填旧 task bot。
 *
 * 幂等：子 Work 行 / delegates 边 / task bot 处理后即消失，重跑是空集；历史租约 id 固定，已存在就跳过；
 *      编号分配器以库里现有最大号与 work_counters 取大值 +1，不重号。
 * 回滚：迁移前备份（prod 副本演练见 u53 / ./sha.sh migrate verify）。
 */
const MIGRATION_ID = 'legacy-work-migrate';
const BACKFILL = '（历史回填）';
const WORKER_COLOR = '#fbbf24';
const WORKER_INSTRUCTIONS =
    'worker 视角：只做租约里的那条 WorkItem；交付写 deliverable / receipt（带 fencing token）。';

interface TaskInfo {
    id: string;
    number: number;
    title: string;
    projectId: string;
    status: string;
    closedAt: number | null;
    createdAt: number;
    updatedAt: number;
    ownerBotId: string;
}

interface AllocState {
    nextNumber: number;
    nextSeq: number;
    ids: Set<string>;
    numbers: Set<number>;
    touched: boolean;
}

interface NewItemFields {
    workitem: string;
    status: string;
    createdAt: number;
    updatedAt: number;
    source: string;
    sourceSeq: number | null;
    assignee: string | null;
    deliverable: string;
    receipt: string;
}

function hasColumn(rt: MigrationRuntime, table: string, column: string): boolean {
    return rt.hasTable(table) && rt.columns(table).has(column);
}

function num(value: unknown, fallback = 0): number {
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
}

function str(value: unknown): string {
    return value === null || value === undefined ? '' : String(value);
}

function countRows(rt: MigrationRuntime, sql: string): number {
    try {
        return num((rt.db.prepare(sql).get() as { n: number }).n);
    } catch {
        return 0;
    }
}

export const migration: Migration = {
    id: 'legacy-work-migrate',
    title: '遗留数据迁移：旧子 Work → 父 WorkItem · 旧 task bot → worker bot + 历史租约 · 旧字段清理 + 补值',
    plan: {
        from: '子 Work（delegates 边 + 子 work_tasks/WorkItem）· task bot · legacy delegation（lease_id NULL）· pinned_at',
        to: '子 WorkItem 归父 Work（重编号）· worker bot + released 历史租约 · delegation 挂租约 · 旧形态已删 · 字段补值',
        note: '幂等：迁移后旧形态消失；chat_entries / agent_session_messages 原地不动；迁移前备份',
        rows: (rt) =>
            countRows(rt, "SELECT COUNT(*) AS n FROM work_links WHERE kind = 'delegates'") +
            countRows(rt, "SELECT COUNT(*) AS n FROM agent_bots WHERE type = 'task'"),
    },
    done: (rt) => {
        if (
            rt.hasTable('work_links') &&
            countRows(rt, "SELECT COUNT(*) AS n FROM work_links WHERE kind = 'delegates'") > 0
        )
            return false;
        if (rt.hasTable('agent_bots') && countRows(rt, "SELECT COUNT(*) AS n FROM agent_bots WHERE type = 'task'") > 0)
            return false;
        if (
            hasColumn(rt, 'work_delegations', 'lease_id') &&
            countRows(rt, 'SELECT COUNT(*) AS n FROM work_delegations WHERE lease_id IS NULL') > 0
        )
            return false;
        if (
            hasColumn(rt, 'work_delegations', 'parent_batch_id') &&
            countRows(rt, 'SELECT COUNT(*) AS n FROM work_delegations WHERE parent_batch_id IS NOT NULL') > 0
        )
            return false;
        if (
            hasColumn(rt, 'work_delegations', 'child_batch_id') &&
            countRows(rt, 'SELECT COUNT(*) AS n FROM work_delegations WHERE child_batch_id IS NOT NULL') > 0
        )
            return false;
        if (
            hasColumn(rt, 'work_tasks', 'pinned_at') &&
            countRows(rt, 'SELECT COUNT(*) AS n FROM work_tasks WHERE pinned_at IS NOT NULL') > 0
        )
            return false;
        return true;
    },
    up: (rt) => {
        rt.transaction(() => {
            if (!rt.hasTable('work_tasks') || !rt.hasTable('work_items')) return;
            const db = rt.db;
            const hasLinks = rt.hasTable('work_links');
            const hasBots = rt.hasTable('agent_bots');
            const hasDelegations = rt.hasTable('work_delegations');
            const hasJournal = rt.hasTable('work_journal');
            const hasArtifacts = rt.hasTable('work_artifacts');
            const hasLeases = rt.hasTable('work_worker_leases');
            const hasCounters = rt.hasTable('work_counters');
            const hasFocus = rt.hasTable('chat_focus_work');

            // 0. 快照旧任务（子 Work 行后面会删，租约时间戳 / 标题还要用）
            const tasks = new Map<string, TaskInfo>();
            const taskRows = db
                .prepare(
                    'SELECT id, number, title, project_id, status, closed_at, created_at, updated_at, owner_bot_id FROM work_tasks',
                )
                .all() as Array<Record<string, unknown>>;
            for (const row of taskRows) {
                const id = str(row['id']);
                tasks.set(id, {
                    id,
                    number: num(row['number']),
                    title: str(row['title']),
                    projectId: str(row['project_id']),
                    status: str(row['status']),
                    closedAt:
                        row['closed_at'] === null || row['closed_at'] === undefined ? null : num(row['closed_at']),
                    createdAt: num(row['created_at']),
                    updatedAt: num(row['updated_at']),
                    ownerBotId: str(row['owner_bot_id']),
                });
            }

            // 1. delegates 边（from = 父，to = 子）
            const childToParent = new Map<string, string>();
            if (hasLinks) {
                const linkRows = db
                    .prepare("SELECT from_id, to_id FROM work_links WHERE kind = 'delegates' ORDER BY rowid ASC")
                    .all() as Array<Record<string, unknown>>;
                for (const row of linkRows) {
                    const parentId = str(row['from_id']);
                    const childId = str(row['to_id']);
                    if (!tasks.has(parentId) || !tasks.has(childId) || childId === parentId) continue;
                    if (!childToParent.has(childId)) childToParent.set(childId, parentId);
                }
            }

            // 2. task bot（domain_id = 旧 task id）
            const taskBotByTask = new Map<string, string>();
            const taskBots: Array<{ id: string; domainId: string }> = [];
            if (hasBots) {
                const botRows = db.prepare("SELECT id, domain_id FROM agent_bots WHERE type = 'task'").all() as Array<
                    Record<string, unknown>
                >;
                for (const row of botRows) {
                    const botId = str(row['id']);
                    const domainId = str(row['domain_id']);
                    taskBots.push({ id: botId, domainId });
                    if (tasks.has(domainId) && !taskBotByTask.has(domainId)) taskBotByTask.set(domainId, botId);
                }
            }

            // 3. WorkItem 编号 / seq 分配（父内重编号，跳过已占用的号与 id）
            const allocStates = new Map<string, AllocState>();
            const stateOf = (taskId: string): AllocState => {
                const existing = allocStates.get(taskId);
                if (existing !== undefined) return existing;
                const rows = db
                    .prepare('SELECT id, number, seq FROM work_items WHERE task_id = ?')
                    .all(taskId) as Array<Record<string, unknown>>;
                const ids = new Set<string>();
                const numbers = new Set<number>();
                let maxNumber = 0;
                let maxSeq = 0;
                for (const row of rows) {
                    ids.add(str(row['id']));
                    const n = num(row['number']);
                    numbers.add(n);
                    if (n > maxNumber) maxNumber = n;
                    const seq = num(row['seq']);
                    if (seq > maxSeq) maxSeq = seq;
                }
                let counterNext = 0;
                if (hasCounters) {
                    const counter = db
                        .prepare('SELECT next FROM work_counters WHERE scope = ?')
                        .get(`workitemnum:${taskId}`) as { next?: number } | undefined;
                    if (counter !== undefined) counterNext = num(counter.next);
                }
                const state: AllocState = {
                    nextNumber: Math.max(counterNext, maxNumber + 1),
                    nextSeq: maxSeq + 1,
                    ids,
                    numbers,
                    touched: false,
                };
                allocStates.set(taskId, state);
                return state;
            };
            const allocateNumber = (taskId: string): number => {
                const state = stateOf(taskId);
                let candidate = state.nextNumber;
                while (state.numbers.has(candidate) || state.ids.has(`u${String(candidate)}`)) candidate += 1;
                state.nextNumber = candidate + 1;
                state.numbers.add(candidate);
                state.ids.add(`u${String(candidate)}`);
                state.touched = true;
                return candidate;
            };
            const insertItem = (taskId: string, fields: NewItemFields): string => {
                const state = stateOf(taskId);
                const number = allocateNumber(taskId);
                const id = `u${String(number)}`;
                const seq = state.nextSeq;
                state.nextSeq += 1;
                db.prepare(
                    'INSERT INTO work_items (task_id, id, number, workitem, source_message_id, source_entry_seq, status, seq, created_at, updated_at, assignee_bot_id, deliverable, receipt) ' +
                        'VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
                ).run(
                    taskId,
                    id,
                    number,
                    fields.workitem,
                    fields.source,
                    fields.sourceSeq,
                    fields.status,
                    seq,
                    fields.createdAt,
                    fields.updatedAt,
                    fields.assignee,
                    fields.deliverable,
                    fields.receipt,
                );
                return id;
            };

            // 4. 子 Work → 父 Work
            const childRepIds = new Map<string, string>();
            for (const [childId, parentId] of childToParent) {
                const child = tasks.get(childId);
                if (child === undefined || !tasks.has(parentId)) continue;
                const childBotId = taskBotByTask.get(childId) ?? null;

                // 4.1 子 Work 自己 → 父 Work 的一条代表 WorkItem
                const repId = insertItem(parentId, {
                    workitem: `原 #${String(child.number)} ${child.title}`,
                    status: child.status === 'closed' ? 'closed' : 'open',
                    createdAt: child.createdAt,
                    updatedAt: child.updatedAt || child.createdAt,
                    source: '',
                    sourceSeq: null,
                    assignee: childBotId,
                    deliverable: `${BACKFILL}旧子 Work #${String(child.number)}「${child.title}」迁移为父 Work 的 WorkItem`,
                    receipt: `${BACKFILL}迁移 153 ${MIGRATION_ID}：原状态 ${child.status}；历史会话 ${childId}`,
                });
                childRepIds.set(childId, repId);

                // 4.2 子 Work 的 WorkItem → 父 Work（重编号 / seq / 标题带原号）
                const moved = new Map<string, string>();
                const itemRows = db
                    .prepare('SELECT * FROM work_items WHERE task_id = ? ORDER BY seq ASC, rowid ASC')
                    .all(childId) as Array<Record<string, unknown>>;
                for (const item of itemRows) {
                    const oldId = str(item['id']);
                    const oldNumber = num(item['number']);
                    const oldStatus = str(item['status']);
                    const rawText = str(item['workitem']).trim();
                    const prefix = `[原 #${String(child.number)}]`;
                    const text =
                        rawText === ''
                            ? `${prefix} ${child.title}`
                            : rawText.startsWith(prefix)
                              ? rawText
                              : `${prefix} ${rawText}`;
                    const existingAssignee = str(item['assignee_bot_id']);
                    const deliverable = str(item['deliverable']);
                    const receipt = str(item['receipt']);
                    const newId = insertItem(parentId, {
                        workitem: text,
                        status: oldStatus === '' ? 'open' : oldStatus,
                        createdAt: num(item['created_at']),
                        updatedAt: num(item['updated_at'], num(item['created_at'])),
                        source: str(item['source_message_id']),
                        sourceSeq:
                            item['source_entry_seq'] === null || item['source_entry_seq'] === undefined
                                ? null
                                : num(item['source_entry_seq']),
                        assignee: existingAssignee === '' ? childBotId : existingAssignee,
                        deliverable:
                            deliverable !== ''
                                ? deliverable
                                : `${BACKFILL}迁移自旧子 Work #${String(child.number)} 的 WorkItem #${String(oldNumber)}`,
                        receipt:
                            receipt !== ''
                                ? receipt
                                : `${BACKFILL}迁移 153 ${MIGRATION_ID}：旧子 Work #${String(child.number)} 原 WorkItem #${String(oldNumber)}（状态 ${oldStatus}）`,
                    });
                    moved.set(oldId, newId);
                }
                db.prepare('DELETE FROM work_items WHERE task_id = ?').run(childId);

                // 4.3 journal：chat_id 改父；workitem_id 映射（空/未知 → 子代表条目）
                if (hasJournal) {
                    const hasSearchText = rt.columns('work_journal').has('search_text');
                    const journalRows = db
                        .prepare('SELECT seq, workitem_id FROM work_journal WHERE chat_id = ?')
                        .all(childId) as Array<Record<string, unknown>>;
                    const updateJournal = hasSearchText
                        ? db.prepare(
                              'UPDATE work_journal SET chat_id = ?, workitem_id = ?, search_text = search_text WHERE seq = ?',
                          )
                        : db.prepare('UPDATE work_journal SET chat_id = ?, workitem_id = ? WHERE seq = ?');
                    for (const row of journalRows) {
                        const mapped = moved.get(str(row['workitem_id'])) ?? repId;
                        updateJournal.run(parentId, mapped, num(row['seq']));
                    }
                }

                // 4.4 artifacts：chat_id 改父；撞 UNIQUE(chat_id,url) 时先到先得 + 合并缺失字段再删重复行
                if (hasArtifacts) {
                    const artifactRows = db
                        .prepare('SELECT * FROM work_artifacts WHERE chat_id = ? ORDER BY rowid ASC')
                        .all(childId) as Array<Record<string, unknown>>;
                    const findTarget = db.prepare(
                        'SELECT id, label, title, workitem_id, source_message_id, source_entry_seq, status, checked_at ' +
                            'FROM work_artifacts WHERE chat_id = ? AND url = ?',
                    );
                    const moveArtifact = db.prepare(
                        'UPDATE work_artifacts SET chat_id = ?, workitem_id = ? WHERE id = ?',
                    );
                    const mergeArtifact = db.prepare(
                        'UPDATE work_artifacts SET label = ?, title = ?, workitem_id = ?, source_message_id = ?, source_entry_seq = ?, status = ?, checked_at = ? WHERE id = ?',
                    );
                    const deleteArtifact = db.prepare('DELETE FROM work_artifacts WHERE id = ?');
                    for (const row of artifactRows) {
                        const url = str(row['url']);
                        const mappedWi = moved.get(str(row['workitem_id'])) ?? repId;
                        const target = findTarget.get(parentId, url) as Record<string, unknown> | undefined;
                        if (target === undefined) {
                            moveArtifact.run(parentId, mappedWi, str(row['id']));
                            continue;
                        }
                        const pickNum = (a: unknown, b: unknown): number | null => {
                            if (a !== null && a !== undefined) return num(a);
                            if (b !== null && b !== undefined) return num(b);
                            return null;
                        };
                        mergeArtifact.run(
                            str(target['label']) !== '' ? str(target['label']) : str(row['label']),
                            str(target['title']) !== '' ? str(target['title']) : str(row['title']),
                            str(target['workitem_id']) !== '' ? str(target['workitem_id']) : mappedWi,
                            str(target['source_message_id']) !== ''
                                ? str(target['source_message_id'])
                                : str(row['source_message_id']),
                            pickNum(target['source_entry_seq'], row['source_entry_seq']),
                            str(target['status']) !== '' ? str(target['status']) : str(row['status']) || 'live',
                            pickNum(target['checked_at'], row['checked_at']),
                            str(target['id']),
                        );
                        deleteArtifact.run(str(row['id']));
                    }
                }

                // 4.5 聚焦指针改指父 Work
                if (hasFocus)
                    db.prepare('UPDATE chat_focus_work SET work_id = ? WHERE work_id = ?').run(parentId, childId);
            }

            const hasProjects = rt.hasTable('work_projects');

            // ── 5. 旧 task bot → worker bot + 历史租约 ──
            const resolveParentBot = (task: TaskInfo): string => {
                if (task.ownerBotId !== '') return task.ownerBotId;
                if (hasBots && hasProjects && task.projectId !== '') {
                    const dirBot = db
                        .prepare(
                            "SELECT id FROM agent_bots WHERE entity_kind = 'dir' AND domain_id = ? AND deleted_at IS NULL ORDER BY rowid LIMIT 1",
                        )
                        .get(task.projectId) as { id?: string } | undefined;
                    if (dirBot?.id !== undefined) return String(dirBot.id);
                }
                return '';
            };
            const createHistoricalLease = (input: {
                task: TaskInfo;
                workId: string;
                parentBotId: string;
                workerBotId: string;
                sessionId: string;
            }): string => {
                const leaseId = `wl-legacy-${input.sessionId}`;
                if (!hasLeases) return leaseId;
                const exists = db.prepare('SELECT 1 AS x FROM work_worker_leases WHERE id = ?').get(leaseId);
                if (exists !== undefined) return leaseId;
                const maxRow = db
                    .prepare(
                        'SELECT COALESCE(MAX(fencing_token), 0) AS maxToken FROM work_worker_leases WHERE work_id = ?',
                    )
                    .get(input.workId) as { maxToken?: number } | undefined;
                const token = num(maxRow?.maxToken) + 1;
                const createdAt = input.task.createdAt;
                const endedAt = input.task.closedAt;
                const updatedAt = endedAt ?? createdAt;
                db.prepare(
                    'INSERT INTO work_worker_leases (id, work_id, parent_bot_id, worker_bot_id, session_id, fencing_token, status, heartbeat_at, expires_at, created_at, updated_at, ended_at) ' +
                        "VALUES (?,?,?,?,?,?, 'released', ?,?,?,?,?)",
                ).run(
                    leaseId,
                    input.workId,
                    input.parentBotId,
                    input.workerBotId,
                    input.sessionId,
                    token,
                    createdAt,
                    createdAt,
                    createdAt,
                    updatedAt,
                    endedAt,
                );
                if (hasCounters) {
                    db.prepare(
                        'INSERT INTO work_counters (scope, next) VALUES (?, ?) ' +
                            'ON CONFLICT(scope) DO UPDATE SET next = MAX(work_counters.next, excluded.next)',
                    ).run(`lease:${input.workId}`, token + 1);
                }
                return leaseId;
            };

            const createdLeaseIds = new Map<string, string>();
            const orderedTaskBots = [...taskBots].sort((a, b) => {
                const na = tasks.get(a.domainId)?.number ?? Number.MAX_SAFE_INTEGER;
                const nb = tasks.get(b.domainId)?.number ?? Number.MAX_SAFE_INTEGER;
                return na - nb || a.id.localeCompare(b.id);
            });
            for (const bot of orderedTaskBots) {
                const task = tasks.get(bot.domainId);
                if (task === undefined) {
                    // 孤儿 task bot（domain_id 指不到现存 task）：无归属、无数据价值，删
                    db.prepare('DELETE FROM agent_bots WHERE id = ?').run(bot.id);
                    continue;
                }
                const isChild = childToParent.has(task.id);
                const workId = isChild ? (childToParent.get(task.id) ?? task.id) : task.id;
                if (!tasks.has(workId)) continue;
                const parentBotId = resolveParentBot(task);
                db.prepare(
                    "UPDATE agent_bots SET type = 'worker', origin = 'worker', deleted_at = NULL, parent_bot_id = ?, instructions = ?, color = ? WHERE id = ?",
                ).run(parentBotId, WORKER_INSTRUCTIONS, WORKER_COLOR, bot.id);
                const sessionId = task.id;
                const leaseId = createHistoricalLease({
                    task,
                    workId,
                    parentBotId,
                    workerBotId: bot.id,
                    sessionId,
                });
                createdLeaseIds.set(task.id, leaseId);
            }

            // ── 6. 仍没有任何 WorkItem 的旧 Work → 补一条代表 WorkItem ──
            const remainingTaskIds = [...tasks.keys()]
                .filter((id) => !childToParent.has(id))
                .sort((a, b) => (tasks.get(a)?.number ?? 0) - (tasks.get(b)?.number ?? 0));
            for (const taskId of remainingTaskIds) {
                const hasItem = db.prepare('SELECT 1 AS x FROM work_items WHERE task_id = ? LIMIT 1').get(taskId);
                if (hasItem !== undefined) continue;
                const task = tasks.get(taskId);
                if (task === undefined) continue;
                const botId = taskBotByTask.get(taskId) ?? null;
                insertItem(taskId, {
                    workitem: task.title,
                    status: task.status === 'closed' ? 'closed' : 'open',
                    createdAt: task.createdAt,
                    updatedAt: task.updatedAt || task.createdAt,
                    source: '',
                    sourceSeq: null,
                    assignee: botId,
                    deliverable: `${BACKFILL}旧 Work 无 WorkItem，按任务标题补一条代表条目`,
                    receipt: `${BACKFILL}迁移 153 ${MIGRATION_ID}：原任务 #${String(task.number)}「${task.title}」（状态 ${task.status}）`,
                });
            }

            // ── 7. 缺的字段补值：deliverable / receipt 空 → 历史回填说明；assignee 空 → 旧 task bot（现 worker） ──
            db.prepare("UPDATE work_items SET deliverable = ? WHERE deliverable = ''").run(
                `${BACKFILL}迁移 153 ${MIGRATION_ID}：旧 WorkItem 未记录交付正文`,
            );
            db.prepare("UPDATE work_items SET receipt = ? WHERE receipt = ''").run(
                `${BACKFILL}迁移 153 ${MIGRATION_ID}：旧 WorkItem 未记录回执`,
            );
            if (hasColumn(rt, 'work_items', 'assignee_bot_id')) {
                const assign = db.prepare(
                    'UPDATE work_items SET assignee_bot_id = ? WHERE task_id = ? AND assignee_bot_id IS NULL',
                );
                for (const [taskId, botId] of taskBotByTask) assign.run(botId, taskId);
            }

            // ── 8. legacy delegation 改写成新形态（挂历史租约 + 补 parent_workitem_id；批列清空） ──
            if (hasDelegations) {
                const delegationCols = rt.columns('work_delegations');
                const delegRows = db
                    .prepare(
                        'SELECT id, parent_task_id, parent_workitem_id, child_task_id, lease_id FROM work_delegations',
                    )
                    .all() as Array<Record<string, unknown>>;
                const setBatch =
                    delegationCols.has('parent_batch_id') || delegationCols.has('child_batch_id')
                        ? `parent_batch_id = ${delegationCols.has('parent_batch_id') ? 'NULL' : 'parent_batch_id'}, ` +
                          `child_batch_id = ${delegationCols.has('child_batch_id') ? 'NULL' : 'child_batch_id'}, `
                        : '';
                const updateDelegation = db.prepare(
                    `UPDATE work_delegations SET ${setBatch}lease_id = ?, parent_workitem_id = ? WHERE id = ?`,
                );
                for (const row of delegRows) {
                    const childId = str(row['child_task_id']);
                    let leaseId = str(row['lease_id']);
                    let parentWi = str(row['parent_workitem_id']);
                    if (leaseId === '' && childToParent.has(childId)) {
                        const candidate = createdLeaseIds.get(childId) ?? `wl-legacy-${childId}`;
                        if (hasLeases) {
                            const exists = db
                                .prepare('SELECT 1 AS x FROM work_worker_leases WHERE id = ?')
                                .get(candidate);
                            if (exists !== undefined) leaseId = candidate;
                        } else {
                            leaseId = candidate;
                        }
                    }
                    if (parentWi === '') {
                        const repId = childRepIds.get(childId);
                        if (repId !== undefined) parentWi = repId;
                    }
                    updateDelegation.run(
                        leaseId === '' ? null : leaseId,
                        parentWi === '' ? null : parentWi,
                        str(row['id']),
                    );
                }
            }

            // ── 9. 清 pinned_at ──
            if (hasColumn(rt, 'work_tasks', 'pinned_at')) {
                db.prepare('UPDATE work_tasks SET pinned_at = NULL WHERE pinned_at IS NOT NULL').run();
            }

            // ── 10. 删旧形态：delegates 边、非 delegates 边折端点、子 Work 行 / 计数器 / flow 事件 ──
            if (hasLinks && childToParent.size > 0) {
                const otherLinks = db
                    .prepare("SELECT rowid, from_id, to_id, kind FROM work_links WHERE kind <> 'delegates'")
                    .all() as Array<Record<string, unknown>>;
                const deleteLink = db.prepare('DELETE FROM work_links WHERE rowid = ?');
                const insertLink = db.prepare('INSERT OR IGNORE INTO work_links (from_id, to_id, kind) VALUES (?,?,?)');
                const fold = (id: string): string => childToParent.get(id) ?? id;
                for (const row of otherLinks) {
                    const fromId = str(row['from_id']);
                    const toId = str(row['to_id']);
                    const newFrom = fold(fromId);
                    const newTo = fold(toId);
                    if (newFrom === fromId && newTo === toId) continue;
                    deleteLink.run(num(row['rowid']));
                    if (newFrom !== newTo && tasks.has(newFrom) && tasks.has(newTo)) {
                        insertLink.run(newFrom, newTo, str(row['kind']));
                    }
                }
            }
            if (hasLinks) db.prepare("DELETE FROM work_links WHERE kind = 'delegates'").run();
            const hasFlowEvents = rt.hasTable('work_flow_events');
            for (const childId of childToParent.keys()) {
                if (hasFlowEvents) db.prepare('DELETE FROM work_flow_events WHERE task_id = ?').run(childId);
                if (hasCounters) {
                    db.prepare('DELETE FROM work_counters WHERE scope = ?').run(`workitemnum:${childId}`);
                    db.prepare('DELETE FROM work_counters WHERE scope = ?').run(`workitem:${childId}`);
                }
                db.prepare('DELETE FROM work_tasks WHERE id = ?').run(childId);
            }

            // ── 11. 清掉不可达的孤儿 artifacts（任务 / 项目 / worker session / bot / 有会话的房都认） ──
            if (hasArtifacts) {
                const conds = [
                    'NOT EXISTS (SELECT 1 FROM work_tasks t WHERE t.id = a.chat_id)',
                    'NOT EXISTS (SELECT 1 FROM work_projects p WHERE p.id = a.chat_id)',
                ];
                if (hasLeases)
                    conds.push('NOT EXISTS (SELECT 1 FROM work_worker_leases l WHERE l.session_id = a.chat_id)');
                if (hasBots)
                    conds.push(
                        'NOT EXISTS (SELECT 1 FROM agent_bots b WHERE b.domain_id = a.chat_id OR b.id = a.chat_id)',
                    );
                if (rt.hasTable('chat_entries'))
                    conds.push('NOT EXISTS (SELECT 1 FROM chat_entries e WHERE e.chat_id = a.chat_id)');
                const orphans = db
                    .prepare(`SELECT a.id FROM work_artifacts a WHERE ${conds.join(' AND ')}`)
                    .all() as Array<{
                    id: string;
                }>;
                const deleteArtifact = db.prepare('DELETE FROM work_artifacts WHERE id = ?');
                for (const row of orphans) deleteArtifact.run(str(row.id));
            }

            // ── 12. 落盘 WorkItem 号计数器 ──
            if (hasCounters) {
                const upsertCounter = db.prepare(
                    'INSERT INTO work_counters (scope, next) VALUES (?, ?) ' +
                        'ON CONFLICT(scope) DO UPDATE SET next = MAX(work_counters.next, excluded.next)',
                );
                for (const [taskId, state] of allocStates) {
                    if (!state.touched) continue;
                    upsertCounter.run(`workitemnum:${taskId}`, state.nextNumber);
                }
            }

            rt.log(
                `legacy-work-migrate：${String(childToParent.size)} 个子 Work 并入父 Work；` +
                    `${String(taskBots.length)} 个旧 task bot → worker；` +
                    `${String(childRepIds.size)} 条代表 WorkItem；补值 / 清理完成`,
            );
        });
    },
};
