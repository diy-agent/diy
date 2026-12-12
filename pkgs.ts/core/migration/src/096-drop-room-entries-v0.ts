import type { Migration } from './types.js';

/**
 * 删掉 `room_entries_v0`（2026-12-12，u259）。
 *
 * ## 它是什么
 *
 * 085（`entries-derived`）把 `room_entries` 换成「从 `entity_items` 读时派生」，
 * 老表**改名留档**成 `room_entries_v0` —— 当时的理由是「对账脚本靠它」：
 * 派生结果要能跟老表逐条比，比完才敢说「派生是等价的」。
 *
 * ## 为什么现在能删
 *
 * 1. **对账早已做完**：085 之后 `entries` 不再有写端，派生公式在
 *    `db.ts` 的 `entriesFromItems` 里被测试钉着（`entries-derived` 那一组）；
 * 2. **零读端**：全仓只有两处提到它 —— `migrate-worker` 的「结果」计数（本次一起删）
 *    和 092 迁移里换 id 的批量列清单（历史迁移，跑过的库不会再跑）；
 * 3. 它白占 **11.3 MB**（生产库实盘：`dbstat` 里排第二，仅次于 `entity_items`），
 *    而里面存的是 085 那一刻的条目拷贝 —— 内容全在 `entity_items` 里。
 *
 * ## 备注（删之前留下的判据）
 *
 * 「留档表」该留多久：**留到它的对账对象不再变**，而不是留到天荒地老。
 * `room_entries` 的对账对象是 `entity_items`（写端只增），派生公式又被测试钉住，
 * 所以对账结论一旦成立就永久成立 —— 这时留档表只剩「占空间」。
 * 反过来，如果派生公式将来要改（比如渲染器变了），要重新对账就得有当时的原始布尔，
 * 而那时应该从 `entity_items` 重新派生出**旧公式的结果**做对比，不是靠这张快照。
 *
 * 判据：`DROP TABLE` 之后文件**不会立刻变小**（页进了 freelist，要 `VACUUM` 才还给文件系统）；
 * 这一步只保证「表不在了、不再占页」。
 */
export const migration: Migration = {
    id: 'drop-room-entries-v0',
    title: '删掉留档表 room_entries_v0（085 的对账已完成，零读端）',
    plan: {
        from: '`room_entries_v0`（换 id 时代的条目快照，11.3 MB）',
        to: '不存在；条目真源只有 `entity_items`',
        note: '对账结论已由「派生公式 + 测试」承担；删表后文件不自动变小，要 VACUUM 才还空间',
        rows: (rt) =>
            rt.hasTable('room_entries_v0')
                ? (rt.db.prepare('SELECT COUNT(*) AS n FROM room_entries_v0').get() as { n: number }).n
                : -1,
    },
    done: (rt) => !rt.hasTable('room_entries_v0'),
    up: (rt): void => {
        rt.db.exec('DROP TABLE IF EXISTS room_entries_v0');
    },
};
