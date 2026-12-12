import type { Migration } from './types.js';

/**
 * `task_units` 只剩**一级**：子项并进父条，另补 `owner`（2026-12-09 用户裁）。
 *
 * 人原话：「子项需求和验收这一层级去掉，只有一级了，不要多级，需要一个数据重构」，
 * 三题回答：子项 **并进父条**（不是各自拍平）、checks **仍是多条**（不合并）、owner **留着**。
 *
 * ## 这一条做三件事
 *
 * 1. **子项并进父条**：`parent_id` 非空的行，把它的需求原文（`requirement`，空则 `title`）
 *    作为一条列表项追加到父的 `requirement` 末尾，**它的验收（`checks`）追加到父的 `checks`**
 *    （`note` 标「来自子项 #N」，2026-12-09 复审后补：只并文字会把 531 条人写的验收直接删掉），
 *    然后**删掉子行**。子行上的产物（`artifacts.unit_id`）改挂到父上 —— 不然它们会指到不存在的 unit。
 *    顺序：先算深的（孙子先并进儿子，儿子带着孙子的文字再并进父）—— 一个字不丢。
 * 2. **`parent_id` 全部置 NULL**：列**不删**（与 011 / 019 同一条取舍：SQLite 删列要重建表，
 *    而代码从此完全不读不写它 —— `parent_id` 留着是零成本的死列）。
 * 3. **补 `owner`**：`TEXT NOT NULL DEFAULT ''`，空 = 还没人领（谁在实现：bot / 工作流实例）。
 *
 * ## 幂等
 *
 * `done` 的判据是「没有 `parent_id` 非空的行」且「有 owner 列」。合并过程中不会再产生
 * `parent_id` 非空的行（合并完就 DELETE），所以重跑是空转。
 */
export const migration: Migration = {
    id: 'unit-single-level',
    title: '账本只剩一级：子项（文字 + 验收）并进父条 + 补 owner',
    plan: {
        from: 'task_units 有两级（parent_id 子项），没有 owner',
        to: '一级账本：子项文字并进父条、子行删除；新增 owner 列',
        note: 'parent_id 列保留但不再读写（零成本死列）；子项的 checks 追加到父条（note 标来源）',
        rows: (rt) => {
            if (!rt.hasTable('task_units')) return -1;
            if (!rt.columns('task_units').has('parent_id')) return 0;
            return (
                rt.db.prepare('SELECT COUNT(*) AS n FROM task_units WHERE parent_id IS NOT NULL').get() as {
                    n: number;
                }
            ).n;
        },
    },
    done: (rt) => {
        if (!rt.hasTable('task_units')) return true;
        const cols = rt.columns('task_units');
        if (!cols.has('owner')) return false;
        if (!cols.has('parent_id')) return true; // 新库根本没有这一列：一级账本天生成立
        return (rt.db.prepare('SELECT COUNT(*) AS n FROM task_units WHERE parent_id IS NOT NULL').get() as { n: number })
            .n === 0;
    },
    up: (rt) => {
        if (!rt.hasTable('task_units')) return;
        const cols = rt.columns('task_units');
        if (!cols.has('owner')) {
            rt.db.exec("ALTER TABLE task_units ADD COLUMN owner TEXT NOT NULL DEFAULT ''");
        }
        if (!cols.has('parent_id')) return; // 新库：没有父子这回事，没什么要并的

        interface Check {
            id?: string;
            text?: string;
            botDone?: boolean;
            humanDone?: boolean;
            note?: string;
        }
        interface Row {
            task_id: string;
            id: string;
            parent_id: string | null;
            title: string;
            requirement: string;
            /** 子项编号（`#N`），写进 note 标明这条验收从哪来 */
            number: number;
            /** `checks` 的 JSON 文本（065 已跑过 ⇒ 列一定在） */
            checks: string;
            status: string;
            /** 来源消息 id（`source_message_id`；空串 = 不知道） */
            source: string;
            /** 计划（065 的 `plan`） */
            plan: string;
        }
        const SELECT =
            'SELECT task_id, id, parent_id, title, requirement, number, checks, status, source_message_id AS source, plan FROM task_units';
        const rows = rt.db
            .prepare(`${SELECT} WHERE parent_id IS NOT NULL`)
            .all() as unknown as Row[];
        if (rows.length === 0) return;

        const byKey = new Map<string, Row>();
        for (const row of rt.db.prepare(SELECT).all() as unknown as Row[]) {
            byKey.set(`${row.task_id}\u0000${row.id}`, row);
        }
        const childrenOf = new Map<string, Row[]>();
        for (const row of rows) {
            const key = `${row.task_id}\u0000${row.parent_id}`;
            const list = childrenOf.get(key);
            if (list === undefined) childrenOf.set(key, [row]);
            else list.push(row);
        }

        /**
         * key → 已并进这条的子项文字（**追加段**，不含它自己原本的正文）。
         *
         * 为什么分成「自己 + 追加段」而不是一个整串：这条自己也要并进父时，
         * 拿出来的必须是「自己的正文 + 已经并进来的子项」—— 只取整串就会把正文吞掉
         * （第一版就是这么丢的：儿子的标题没了，只剩孙子那行）。
         */
        const mergedIn = new Map<string, string>();

        /** 一条 unit 自己那段文字：requirement 为主，空则回落 title */
        const ownOf = (row: Row): string => (row.requirement.trim() === '' ? row.title : row.requirement).trim();

        /**
         * key → 已并进来的**验收**（子项的 checks）。
         *
         * 与 `mergedIn` 同一套「自己 + 追加段」的理由：子项可能自己也并了几条孙子的验收，
         * 拿库里的旧值去拼会把孙子那段吞掉。
         */
        const mergedChecks = new Map<string, Check[]>();
        const parseChecks = (raw: string): Check[] => {
            try {
                const parsed: unknown = JSON.parse(raw === '' ? '[]' : raw);
                return Array.isArray(parsed) ? (parsed as Check[]) : [];
            } catch {
                return [];
            }
        };
        const ownChecksOf = (row: Row): Check[] => parseChecks(row.checks);
        const wholeChecksOf = (row: Row): Check[] => [
            ...ownChecksOf(row),
            ...(mergedChecks.get(`${row.task_id}\u0000${row.id}`) ?? []),
        ];
        const appendChecks = (parent: Row, list: Check[]): void => {
            const key = `${parent.task_id}\u0000${parent.id}`;
            mergedChecks.set(key, [...(mergedChecks.get(key) ?? []), ...list]);
        };

        /** 这条并完之后的样子 = 自己的正文 + 已并进来的子项（统一在这里算，不依赖库里的旧值） */
        const wholeOf = (row: Row): string => {
            const own = ownOf(row);
            const extra = mergedIn.get(`${row.task_id}\u0000${row.id}`) ?? '';
            if (extra === '') return own;
            return own === '' ? extra : `${own}\n\n${extra}`;
        };

        const append = (parent: Row, chunk: string): void => {
            const key = `${parent.task_id}\u0000${parent.id}`;
            const prev = mergedIn.get(key) ?? '';
            mergedIn.set(key, prev === '' ? chunk : `${prev}\n\n${chunk}`);
        };

        // 深的先处理：每轮只并「自己已经没有子项」的那一批，并完再扫一轮。
        // 判据直接查库（`parent_id` 还在），不用另维护一份影子结构 —— 影子漏同步一次
        // 就会像原来那样把「还有子项」误判成「已无可并」，那一层的文字就留在将被删掉的行里。
        const hasChildren = (taskId: string, unitId: string): boolean =>
            (
                rt.db
                    .prepare('SELECT COUNT(*) AS n FROM task_units WHERE task_id = ? AND parent_id = ?')
                    .get(taskId, unitId) as { n: number }
            ).n > 0;

        /** 父不存在的子项：不并、不删，最后拍平成顶层（2026-12-09 复审） */
        let orphanedChildren = 0;
        let pending = rows.slice();
        let guard = 0;
        while (pending.length > 0 && guard < 50) {
            guard += 1;
            const stillPending: Row[] = [];
            let progressed = false;
            for (const child of pending) {
                if (hasChildren(child.task_id, child.id)) {
                    stillPending.push(child); // 自己还有子项没并完：等下一轮
                    continue;
                }
                const parentKey = `${child.task_id}\u0000${child.parent_id}`;
                const parent = byKey.get(parentKey);
                /*
                 * 父不在（悬空 / 已删）⇒ **不删也不并**，留给最后那一步拍平成顶层。
                 * 2026-12-09 复审：原来这里无条件 DELETE，一条父不存在的子项会被静默吃掉，
                 * 日志还写着「并进父条」—— 人再也找不到它。
                 */
                if (parent === undefined) {
                    orphanedChildren += 1;
                    continue;
                }
                const text = wholeOf(child);
                if (text !== '') append(parent, `- ${text.replace(/\n/g, '\n  ')}`);
                /*
                 * 验收一起搬（2026-12-09 复审：只搬文字会让 531 条人写的验收凭空消失）。
                 * `note` 用**子项标题**标来源 —— 号（`#N`）不回收，写号等于引一条已删的行。
                 */
                const shortTitle =
                    child.title.trim() === ''
                        ? `#${String(child.number)}`
                        : child.title.trim().length > 20
                          ? `${child.title.trim().slice(0, 20)}…`
                          : child.title.trim();
                const from = `来自子项「${shortTitle}」`;
                const childChecks = wholeChecksOf(child).map((check) => ({
                    ...check,
                    note: check.note === undefined || check.note === '' ? from : `${check.note}（${from}）`,
                }));
                if (childChecks.length > 0) appendChecks(parent, childChecks);
                /*
                 * 删掉之前把子行的**身份**留档（2026-12-09 复审：状态 / 来源 / 计划原来一并消失）。
                 * 写进与 `unit_drop` 同一个事件名；读端真系是 `unit_events`（迁移 095 把它搬过去了，
                 * 原 `events` 表本身已随迁移 101 删掉）。
                 */
                rt.db
                    .prepare(
                        "INSERT INTO events (at, event, subject, data) VALUES (?, 'task.unit.dropped', ?, ?)",
                    )
                    .run(
                        Date.now(),
                        child.task_id,
                        JSON.stringify({
                            id: child.id,
                            number: child.number,
                            title: child.title,
                            status: child.status,
                            source: child.source,
                            plan: child.plan,
                            checks: parseChecks(child.checks),
                            reason: `并进父条 ${String(parent.number)}（067-unit-single-level）`,
                        }),
                    );
                rt.db
                    .prepare('UPDATE artifacts SET unit_id = ? WHERE entity_id = ? AND unit_id = ?')
                    .run(child.parent_id, child.task_id, child.id);
                rt.db.prepare('DELETE FROM task_units WHERE task_id = ? AND id = ?').run(child.task_id, child.id);
                progressed = true;
            }
            if (!progressed) break; // 剩下的互相当父（脏数据成环）：下一段单独收
            pending = stillPending;
        }

        // 文本与验收都可能只并了一边（子项没正文 / 没验收），所以键取两份的并集
        for (const key of new Set([...mergedIn.keys(), ...mergedChecks.keys()])) {
            const extra = mergedIn.get(key) ?? '';
            const [taskId, unitId] = key.split('\u0000');
            const row = rt.db
                .prepare('SELECT title, requirement, checks FROM task_units WHERE task_id = ? AND id = ?')
                .get(taskId, unitId) as { title: string; requirement: string; checks: string } | undefined;
            if (row === undefined) continue;
            const own = row.requirement.trim() === '' ? row.title : row.requirement;
            // 验收：自己的 + 并进来的，**重排 id**（`c1..cN`）—— 两条 id 撞车会让界面上的勾串台
            const checks = [...parseChecks(row.checks), ...(mergedChecks.get(key) ?? [])].map((check, index) => ({
                ...check,
                id: `c${String(index + 1)}`,
            }));
            rt.db
                .prepare('UPDATE task_units SET requirement = ?, checks = ? WHERE task_id = ? AND id = ?')
                .run(
                    `${own.trim()}\n\n${extra}`.trim(),
                    JSON.stringify(checks),
                    taskId,
                    unitId,
                );
        }

        // 剩下来的（只有父链成环这种脏数据才会走到）：**不删**，只把挂点归零
        // —— 它们的文字还在自己身上，拍平成顶层，人还能看见。
        //
        // 数**库里的现状**，不是 `rows` 快照：快照里的 `parent_id` 不会跟着删除而变，
        // 拿它数会把每一条正常并入的行也算成「成环」（第一版就这么误报了 485 行）。
        const orphaned = (
            rt.db.prepare('SELECT COUNT(*) AS n FROM task_units WHERE parent_id IS NOT NULL').get() as { n: number }
        ).n;
        rt.db.exec('UPDATE task_units SET parent_id = NULL WHERE parent_id IS NOT NULL');
        rt.log(
            `账本并成一级：${String(rows.length - orphanedChildren)} 条子项并进父条（文字 + ${String(
                [...mergedChecks.values()].reduce((sum, list) => sum + list.length, 0),
            )} 条验收），新增 owner 列` +
                (orphanedChildren === 0 ? '' : `（另有 ${String(orphanedChildren)} 条子项父行不存在，未并、拍平成顶层）`) +
                (orphaned === 0 ? '' : `（另有 ${String(orphaned)} 行父链成环，未并入、拍平成顶层）`),
        );
    },
};
