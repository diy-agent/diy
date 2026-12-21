import { randomBytes } from 'node:crypto';

import type { Migration } from './types.js';

/**
 * 旧项目 id（`proj:diy` / `proj:cops`）换成 UUIDv7 并清洗引用（2026-12-20，批 15 / u42）。
 *
 * 为什么：这两个旧项目 id 把项目名编进了主键（`proj:diy` / `proj:cops`）—— 改名不换 id、
 * 重名会串、以后做数据重构也没法靠稳定 id 定位。新项目早已用 UUIDv7，这里把存量的两个
 * 旧 id 换成 UUIDv7，引用一次清洗干净。
 *
 * 改什么（只动结构化引用，不改历史原话）：
 *   1. `work_projects.id` → 新 UUIDv7（原行复制成新 id + 删旧行；`work_tasks.project_id` 先跟着改）；
 *   2. `work_tasks.project_id` / `agent_bots.domain_id`；
 *   3. `chat_entries` / `chat_deliveries` / `chat_asks` / `chat_read` / `work_journal` /
 *      `agent_turns` 的 `chat_id`（含 FTS 表里的 chat_id；附 `work_artifacts.chat_id` /
 *      `chat_drafts.owner_id`）；
 *   4. `chat_entries.item` 的结构化字段（`origin.chatId` / `projectId` 等引用键 + `mentions`）；
 *   5. `/project/diy`、`/project/proj:diy`、`/project/cops` 等链接 → `/project/<新 uuid>`
 *      （`chat_entries.item` 与 `work_artifacts.url/label`）。
 *
 * 不改：正文里裸提到 `proj:diy` 的散文（历史原话）；`data.args` / `data.result` 里的历史
 * 工具入参与输出（只在里面替换 `/project/` 链接）；`agent_session_messages`（历史会话原话）。
 *
 * 幂等判据：`work_projects` 里不再有这两个旧 id。
 */
const LEGACY_IDS = ['proj:diy', 'proj:cops'] as const;

/** 引用键：这些字段的**整串值**等于旧 id 时改指新 id */
const REF_KEYS = new Set([
    'chatId',
    'chat_id',
    'roomId',
    'room_id',
    'projectId',
    'project_id',
    'homeChatId',
    'home_chat_id',
    'domainId',
    'domain_id',
]);

/** 历史正文 / 工具入参输出：不做**字段级**替换（链接仍替换） */
const SKIP_KEYS = new Set(['text', 'args', 'result', 'output', 'job', 'summary', 'command', 'tail', 'preview']);

function uuidv7(): string {
    const bytes = randomBytes(16);
    bytes.writeUIntBE(Date.now(), 0, 6);
    bytes[6] = 0x70 | (bytes[6]! & 0x0f);
    bytes[8] = 0x80 | (bytes[8]! & 0x3f);
    const hex = bytes.toString('hex');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 一条旧项目 id 的链接替换规则（`/project/diy` / `/project/proj:diy` / 编码冒号形态 → 新地址） */
interface LinkRule {
    pattern: RegExp;
    to: string;
}

function linkRuleOf(oldId: string, newId: string, name: string): LinkRule {
    const local = oldId.replace(/^proj:/, '');
    /*
     * 旧地址是把 `proj:` 前缀剥掉（`/project/diy`），但也见过没剥的（`/project/proj:diy`）与
     * URL 编码冒号（`proj%3Adiy`）。后缀边界排除 `[A-Za-z0-9_.-]` —— 防 `/project/diy` 误伤
     * `/project/diy-research`（另一个项目）。
     */
    const locals = [...new Set([local, name].filter((item) => item !== ''))];
    const alternatives = locals.map((item) => escapeRegExp(item)).join('|');
    const pattern = new RegExp(`/project/(?:(?:proj:|proj%3[Aa])?(?:${alternatives}))(?![A-Za-z0-9_.-])`, 'g');
    return { pattern, to: `/project/${newId}` };
}

function rewriteLinks(text: string, rules: readonly LinkRule[]): string {
    let next = text;
    for (const rule of rules) next = next.replace(rule.pattern, rule.to);
    return next;
}

/** 递归改 `chat_entries.item` 的结构化引用字段；返回是否改过 */
function rewriteItemRefs(
    value: unknown,
    mapping: ReadonlyMap<string, string>,
    state: { changed: boolean },
): unknown {
    if (Array.isArray(value)) {
        for (let index = 0; index < value.length; index += 1) {
            value[index] = rewriteItemRefs(value[index], mapping, state);
        }
        return value;
    }
    if (value === null || typeof value !== 'object') return value;
    const record = value as Record<string, unknown>;
    const isProjectSnapshot = record['type'] === 'project';
    for (const [key, inner] of Object.entries(record)) {
        if (key === 'mentions' && Array.isArray(inner)) {
            for (const item of inner) {
                if (item === null || typeof item !== 'object') continue;
                const ref = item as Record<string, unknown>;
                const id = ref['id'];
                if (typeof id === 'string' && mapping.has(id)) {
                    ref['id'] = mapping.get(id);
                    state.changed = true;
                }
            }
            continue;
        }
        if ((key === 'recipients' || key === 'members') && Array.isArray(inner)) {
            for (let index = 0; index < inner.length; index += 1) {
                const entry = inner[index];
                if (typeof entry === 'string' && mapping.has(entry)) {
                    inner[index] = mapping.get(entry);
                    state.changed = true;
                }
            }
            continue;
        }
        if (typeof inner === 'string') {
            if (SKIP_KEYS.has(key)) continue;
            const replaceable = REF_KEYS.has(key) || (key === 'id' && isProjectSnapshot);
            if (replaceable && mapping.has(inner)) {
                record[key] = mapping.get(inner);
                state.changed = true;
            }
            continue;
        }
        if (SKIP_KEYS.has(key)) continue;
        record[key] = rewriteItemRefs(inner, mapping, state);
    }
    return value;
}

export const migration: Migration = {
    id: 'project-id-uuid',
    title: '旧项目 id（proj:diy / proj:cops）换成 UUIDv7 并清洗全部引用',
    plan: {
        from: 'work_projects.id = proj:diy / proj:cops（名字编进了主键）',
        to: 'work_projects.id = UUIDv7；引用列 / 结构化字段 / `/project/` 链接改指新 id',
        note: '正文散文里的裸 proj:diy 字样与 agent_session_messages 历史原话不动；旧行在引用改完后再删',
        detail: (rt): string => {
            if (!rt.hasTable('work_projects')) return '这个库没有 work_projects';
            const row = rt.db
                .prepare(`SELECT COUNT(*) AS n FROM work_projects WHERE id IN (${LEGACY_IDS.map(() => '?').join(',')})`)
                .get(...LEGACY_IDS) as { n: number };
            if (row.n === 0) return '没有旧项目 id（已迁过或新库）';
            const tasks = rt.hasTable('work_tasks')
                ? (
                      rt.db
                          .prepare(
                              `SELECT COUNT(*) AS n FROM work_tasks WHERE project_id IN (${LEGACY_IDS.map(() => '?').join(',')})`,
                          )
                          .get(...LEGACY_IDS) as { n: number }
                  ).n
                : 0;
            const entries = rt.hasTable('chat_entries')
                ? (
                      rt.db
                          .prepare(
                              `SELECT COUNT(*) AS n FROM chat_entries WHERE chat_id IN (${LEGACY_IDS.map(() => '?').join(',')})`,
                          )
                          .get(...LEGACY_IDS) as { n: number }
                  ).n
                : 0;
            return `${row.n} 个旧项目换新 UUID；关联 ${tasks} 个任务、${entries} 条房间条目`;
        },
    },
    done: (rt): boolean => {
        if (!rt.hasTable('work_projects')) return true;
        const row = rt.db
            .prepare(`SELECT 1 AS x FROM work_projects WHERE id IN (${LEGACY_IDS.map(() => '?').join(',')}) LIMIT 1`)
            .get(...LEGACY_IDS);
        return row === undefined;
    },
    up: (rt): void => {
        const { db } = rt;
        if (!rt.hasTable('work_projects')) return;
        rt.transaction(() => {
            const placeholders = LEGACY_IDS.map(() => '?').join(',');
            const oldProjects = db
                .prepare(
                    `SELECT id, name, workspace, created_at FROM work_projects WHERE id IN (${placeholders}) ORDER BY created_at`,
                )
                .all(...LEGACY_IDS) as Array<{ id: string; name: string; workspace: string | null; created_at: number }>;
            if (oldProjects.length === 0) return;

            // 1. 映射 + 新行（先插父行：work_tasks.project_id 有 FK 指向 work_projects.id）
            const existingIds = new Set(
                (db.prepare('SELECT id FROM work_projects').all() as Array<{ id: string }>).map((row) => row.id),
            );
            const mapping = new Map<string, string>();
            for (const project of oldProjects) {
                let next = uuidv7();
                while (existingIds.has(next) || mapping.has(next)) next = uuidv7();
                existingIds.add(next);
                mapping.set(project.id, next);
            }
            const insertProject = db.prepare(
                'INSERT INTO work_projects (id, name, workspace, created_at) VALUES (?,?,?,?)',
            );
            for (const project of oldProjects) {
                insertProject.run(mapping.get(project.id)!, project.name, project.workspace, project.created_at);
            }

            // 2. 域引用列
            const updateColumn = (table: string, column: string): number => {
                if (!rt.hasTable(table) || !rt.columns(table).has(column)) return 0;
                let changed = 0;
                const update = db.prepare(`UPDATE ${table} SET ${column} = ? WHERE ${column} = ?`);
                for (const [from, to] of mapping) changed += Number(update.run(to, from).changes);
                return changed;
            };

            updateColumn('work_tasks', 'project_id');
            updateColumn('agent_bots', 'domain_id');
            for (const table of [
                'chat_entries',
                'chat_deliveries',
                'chat_asks',
                'chat_read',
                'work_journal',
                'agent_turns',
                'work_artifacts',
            ]) {
                updateColumn(table, 'chat_id');
            }
            updateColumn('chat_drafts', 'owner_id');

            // 3. FTS 的 chat_id 列（触发器只在 search_text 变化时刷；这里显式跟着改）
            for (const [ftsTable, sourceTable] of [
                ['chat_entries_fts', 'chat_entries'],
                ['work_journal_fts', 'work_journal'],
            ] as const) {
                if (!rt.hasTable(ftsTable) || !rt.hasTable(sourceTable)) continue;
                if (!rt.columns(ftsTable).has('chat_id')) continue;
                const update = db.prepare(`UPDATE ${ftsTable} SET chat_id = ? WHERE chat_id = ?`);
                for (const [from, to] of mapping) update.run(to, from);
            }

            // 4. 链接替换规则（每条旧项目一条）
            const rules: LinkRule[] = oldProjects.map((project) =>
                linkRuleOf(project.id, mapping.get(project.id)!, project.name),
            );

            // 5. chat_entries.item：链接替换（所有字符串）+ 结构化引用字段改写（跳过历史正文/工具输出）
            if (rt.hasTable('chat_entries') && rt.columns('chat_entries').has('item')) {
                const hasSearchText = rt.columns('chat_entries').has('search_text');
                const linkedRows = db
                    .prepare(
                        "SELECT seq, item, " +
                            (hasSearchText ? 'search_text' : 'NULL AS search_text') +
                            " FROM chat_entries WHERE item LIKE '%/project/%'",
                    )
                    .all() as Array<{ seq: number; item: string | null; search_text: string | null }>;
                const updateLinked = db.prepare(
                    hasSearchText
                        ? 'UPDATE chat_entries SET item = ?, search_text = ? WHERE seq = ?'
                        : 'UPDATE chat_entries SET item = ? WHERE seq = ?',
                );
                for (const row of linkedRows) {
                    if (typeof row.item !== 'string') continue;
                    const nextItem = rewriteLinks(row.item, rules);
                    if (nextItem === row.item) continue;
                    const nextSearch = typeof row.search_text === 'string' ? rewriteLinks(row.search_text, rules) : null;
                    if (hasSearchText) updateLinked.run(nextItem, nextSearch ?? row.search_text, row.seq);
                    else updateLinked.run(nextItem, row.seq);
                }

                const structuredRows = db
                    .prepare(
                        `SELECT seq, item FROM chat_entries WHERE item LIKE '%"proj:diy"%' OR item LIKE '%"proj:cops"%'`,
                    )
                    .all() as Array<{ seq: number; item: string | null }>;
                const updateItem = db.prepare('UPDATE chat_entries SET item = ? WHERE seq = ?');
                let structuredChanged = 0;
                for (const row of structuredRows) {
                    if (typeof row.item !== 'string') continue;
                    let parsed: unknown;
                    try {
                        parsed = JSON.parse(row.item);
                    } catch {
                        continue; // 坏 JSON 不动（自检会报）
                    }
                    const state = { changed: false };
                    const rewritten = rewriteItemRefs(parsed, mapping, state);
                    if (!state.changed) continue;
                    updateItem.run(JSON.stringify(rewritten), row.seq);
                    structuredChanged += 1;
                }
                rt.log(`chat_entries：链接改写 ${linkedRows.length} 行、结构化字段 ${structuredChanged} 行`);
            }

            // 6. 产物链接（work_artifacts.url / label 里的 /project/…）
            //
            // `UNIQUE (chat_id, url)`：同一房里可能同时存着 `/project/diy` 与 `/project/proj:diy`
            // 两条（旧地址两种写法），改写成同一个新 UUID 后会撞唯一约束 ⇒ 先到先得，后来的合并进
            // 已改写的那条并删掉自己（保留缺失的归属 / 标题 / 来源，不丢信息）。
            if (rt.hasTable('work_artifacts') && rt.columns('work_artifacts').has('url')) {
                const cols = rt.columns('work_artifacts');
                const field = (name: string, fallback: string): string =>
                    cols.has(name) ? name : `${fallback} AS ${name}`;
                const artifactSelect =
                    `id, chat_id, url, ${field('label', "''")}, ${field('requirement_id', "''")}, ` +
                    `${field('title', "''")}, ${field('source_message_id', "''")}, ` +
                    `${field('source_entry_seq', 'NULL')}, ${field('checked_at', 'NULL')}`;
                const rows = db
                    .prepare(
                        `SELECT ${artifactSelect} FROM work_artifacts WHERE url LIKE '%/project/%' OR ${
                            cols.has('label') ? "label LIKE '%/project/%'" : '0'
                        } ORDER BY created_at, id`,
                    )
                    .all() as Array<{
                    id: string;
                    chat_id: string;
                    url: string;
                    label: string;
                    requirement_id: string;
                    title: string;
                    source_message_id: string;
                    source_entry_seq: number | null;
                    checked_at: number | null;
                }>;
                const update = db.prepare(
                    cols.has('label')
                        ? 'UPDATE work_artifacts SET url = ?, label = ? WHERE id = ?'
                        : 'UPDATE work_artifacts SET url = ? WHERE id = ?',
                );
                const findTarget = db.prepare(
                    `SELECT ${artifactSelect} FROM work_artifacts WHERE chat_id = ? AND url = ? AND id <> ? LIMIT 1`,
                );
                const deleteDuplicate = db.prepare('DELETE FROM work_artifacts WHERE id = ?');
                const mergeUpdates: Array<{ column: string; value: string | number }> = [];
                let rewritten = 0;
                let merged = 0;
                for (const row of rows) {
                    const nextUrl = rewriteLinks(row.url ?? '', rules);
                    const nextLabel = rewriteLinks(row.label ?? '', rules);
                    if (nextUrl === row.url && nextLabel === row.label) continue;
                    const target =
                        nextUrl === row.url
                            ? undefined
                            : (findTarget.get(row.chat_id, nextUrl, row.id) as
                                  | typeof row
                                  | undefined);
                    if (target === undefined) {
                        if (cols.has('label')) update.run(nextUrl, nextLabel, row.id);
                        else update.run(nextUrl, row.id);
                        rewritten += 1;
                        continue;
                    }
                    // 合并到已存在的目标行：只补缺失字段（谁先有值算谁的）
                    mergeUpdates.length = 0;
                    const candidate = (column: string, value: string | number | null): void => {
                        if (cols.has(column) && value !== null) mergeUpdates.push({ column, value });
                    };
                    if (!target.requirement_id && row.requirement_id) candidate('requirement_id', row.requirement_id);
                    if (!target.title && row.title) candidate('title', row.title);
                    if (!target.label && nextLabel) candidate('label', nextLabel);
                    if (!target.source_message_id && row.source_message_id) {
                        candidate('source_message_id', row.source_message_id);
                    }
                    if (target.source_entry_seq === null && row.source_entry_seq !== null) {
                        candidate('source_entry_seq', row.source_entry_seq);
                    }
                    if (target.checked_at === null && row.checked_at !== null) {
                        candidate('checked_at', row.checked_at);
                    }
                    if (mergeUpdates.length > 0) {
                        db.prepare(
                            `UPDATE work_artifacts SET ${mergeUpdates
                                .map((item) => `${item.column} = ?`)
                                .join(', ')} WHERE id = ?`,
                        ).run(...mergeUpdates.map((item) => item.value), target.id);
                    }
                    deleteDuplicate.run(row.id);
                    merged += 1;
                }
                if (merged > 0) rt.log(`project-id-uuid：产物链接改写 ${rewritten} 条、合并同址重复 ${merged} 条`);
            }

            // 7. 最后删旧项目行（引用已全部改走新 id，FK 的 ON DELETE CASCADE 不会波及任务）
            const deleteProject = db.prepare('DELETE FROM work_projects WHERE id = ?');
            for (const project of oldProjects) deleteProject.run(project.id);

            rt.log(
                `project-id-uuid：${oldProjects
                    .map((project) => `${project.id} → ${mapping.get(project.id)}`)
                    .join('，')}`,
            );
        });
    },
};
