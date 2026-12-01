import type { Migration } from './types.js';

/**
 * `task_units.id`：slug → `u<number>`（2026-12-01 用户裁「迁移到 number 吧」）。
 *
 * ── 为什么改 ──
 * 上一版（037）里同一个东西有两个身份：`id`（`chaos-cases-drop`，机器用）与 `number`（`#3`，人用）。
 * 两个身份就会漂：改挂点 / 迁移 / 改名时，slug 说的和号指的可能是两条。用户一句「如果是底层使用
 * 那 number 和 key 是不是有点冲突」问到点上 —— 收敛成一个：
 *
 *   · 身份 = `id` = `u3`（系统分配；**与号同源**，永不复用）
 *   · 显示 = `#3`
 *   · 语义 = `title`（中文句子）
 *
 * 这样「key 用什么语言」这个问题自然消失：key 不是人话，也不必是人话。
 *
 * ── 引用要一起改（否则悬空）──
 * 1. `task_units.parent_id`
 * 2. `artifacts.unit_id`（产物归属）
 * 3. `events.data`：journal 的 `unit` 字段、`task.unit.*` 事件的 `id` / `parent`
 *
 * 两阶段改名（先 `~tmp~<task>~<n>` 再 `u<n>`）：目标 id 可能和现有 slug 撞
 * （老库里有 `u1` 这种由旧分配器给的 id），一步 UPDATE 会撞主键。
 */
export const migration: Migration = {
    id: 'unit-id-to-number',
    title: 'task_units.id 改为 u<number>（身份与号合一）',
    plan: {
        from: 'task_units(id = slug)',
        to: 'task_units(id = u<N>)',
        note: '连带改 parent_id / artifacts.unit_id / 事件里的 unit 引用',
        rows: (rt) =>
            rt.hasTable('task_units')
                ? (rt.db.prepare('SELECT COUNT(*) AS n FROM task_units').get() as { n: number }).n
                : -1,
    },
    done: (rt) => {
        if (!rt.hasTable('task_units')) return true;
        const row = rt.db.prepare("SELECT COUNT(*) AS n FROM task_units WHERE id NOT LIKE 'u%'").get() as {
            n: number;
        };
        return row.n === 0;
    },
    up: (rt) => {
        const units = rt.db.prepare('SELECT task_id, id, number, parent_id FROM task_units').all() as Array<{
            task_id: string;
            id: string;
            number: number;
            parent_id: string | null;
        }>;

        // 每个任务一张 旧id → uN；没有 number 的（理论不会，037 已回填）跳过
        const maps = new Map<string, Map<string, string>>();
        for (const unit of units) {
            if (unit.number <= 0) continue;
            const map = maps.get(unit.task_id) ?? new Map<string, string>();
            map.set(unit.id, `u${unit.number}`);
            maps.set(unit.task_id, map);
        }
        const targetOf = (taskId: string, id: string): string => maps.get(taskId)?.get(id) ?? id;

        // ① 两阶段：先挪到临时 id（`~tmp~` 开头，不会与 legit id 冲突）
        const toTemp = rt.db.prepare('UPDATE task_units SET id = ? WHERE task_id = ? AND id = ?');
        for (const unit of units) {
            if (!maps.get(unit.task_id)?.has(unit.id)) continue;
            toTemp.run(`~tmp~${unit.task_id}~${unit.number}`, unit.task_id, unit.id);
        }

        // ② parent_id 用**旧 id** 查映射，改到新 id
        const fixParent = rt.db.prepare('UPDATE task_units SET parent_id = ? WHERE task_id = ? AND id = ?');
        for (const unit of units) {
            const map = maps.get(unit.task_id);
            if (map === undefined) continue;
            const newId = map.get(unit.id);
            if (newId === undefined) continue;
            const newParent = unit.parent_id === null ? null : (map.get(unit.parent_id) ?? unit.parent_id);
            fixParent.run(newParent, unit.task_id, `~tmp~${unit.task_id}~${unit.number}`);
        }

        // ③ 临时 id → uN
        const finalize = rt.db.prepare('UPDATE task_units SET id = ? WHERE task_id = ? AND id = ?');
        for (const unit of units) {
            const map = maps.get(unit.task_id);
            if (map === undefined) continue;
            const newId = map.get(unit.id);
            if (newId === undefined) continue;
            finalize.run(newId, unit.task_id, `~tmp~${unit.task_id}~${unit.number}`);
        }

        // ④ 产物归属
        if (rt.hasTable('artifacts')) {
            const rows = rt.db
                .prepare("SELECT id, entity_id, unit_id FROM artifacts WHERE unit_id <> ''")
                .all() as Array<{
                id: string;
                entity_id: string;
                unit_id: string;
            }>;
            const fix = rt.db.prepare('UPDATE artifacts SET unit_id = ? WHERE id = ?');
            for (const row of rows) {
                const next = targetOf(row.entity_id, row.unit_id);
                if (next !== row.unit_id) fix.run(next, row.id);
            }
        }

        // ⑤ 事件里的引用（journal.unit / unit 事件的 id 与 parent）
        const events = rt.db
            .prepare(
                "SELECT seq, subject, event, data FROM events WHERE event LIKE 'task.unit.%' OR data LIKE '%\"unit\"%'",
            )
            .all() as Array<{ seq: number; subject: string; event: string; data: string }>;
        const fixEvent = rt.db.prepare('UPDATE events SET data = ? WHERE seq = ?');
        for (const row of events) {
            let parsed: Record<string, unknown>;
            try {
                parsed = JSON.parse(row.data) as Record<string, unknown>;
            } catch {
                continue;
            }
            let changed = false;
            if (typeof parsed['unit'] === 'string' && parsed['unit'] !== '') {
                const next = targetOf(row.subject, parsed['unit']);
                if (next !== parsed['unit']) {
                    parsed['unit'] = next;
                    changed = true;
                }
            }
            if (row.event.startsWith('task.unit.')) {
                for (const key of ['id', 'parent'] as const) {
                    const value = parsed[key];
                    if (typeof value === 'string' && value !== '') {
                        const next = targetOf(row.subject, value);
                        if (next !== value) {
                            parsed[key] = next;
                            changed = true;
                        }
                    }
                }
            }
            if (changed) fixEvent.run(JSON.stringify(parsed), row.seq);
        }
    },
};
