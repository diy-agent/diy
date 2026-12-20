import type { Migration } from './types.js';

/**
 * 删除留档表 `task_requirements_legacy`（2026-12-20，批 15 / u43）。
 *
 * 108 把 `task_units` 的 8 个退役列（plan / todos / accept / review_notes / owner /
 * batch / parent_id / kind）先拷进 `task_units_legacy` 再 DROP；125 随术语更名改成
 * `task_requirements_legacy`。产品代码一行不读写它（只读留档），且它是现役表里唯一
 * 不符合 `<pkggroup>_<name>` 的表。留档使命结束 → 删表。
 *
 * 108 / 125 的迁移文件不动（历史迁移只追加）：新库重放到 108 仍会建空留档表，
 * 跑到本条就被 DROP，最终库里没有这张表。
 */
export const migration: Migration = {
    id: 'drop-requirements-legacy',
    title: '删除留档表 task_requirements_legacy（108 退役列留档使命结束）',
    plan: {
        from: 'task_requirements_legacy（108 只读留档表）',
        to: '表不存在（现役表全部符合 <pkggroup>_<name>）',
        note: '只 DROP 表；108 / 125 的迁移文件与留档步骤不动',
        rows: (rt): number => {
            if (!rt.hasTable('task_requirements_legacy')) return 0;
            return (rt.db.prepare('SELECT COUNT(*) AS n FROM task_requirements_legacy').get() as { n: number }).n;
        },
    },
    done: (rt): boolean => !rt.hasTable('task_requirements_legacy'),
    up: (rt): void => {
        rt.transaction(() => {
            if (!rt.hasTable('task_requirements_legacy')) return;
            rt.db.exec('DROP TABLE task_requirements_legacy');
            rt.log('drop-requirements-legacy：已删除留档表 task_requirements_legacy');
        });
    },
};
