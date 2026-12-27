import type { Migration } from './types.js';

/**
 * `flow_runs.spec_version` —— 记下这条 run 用的是第几版定义（2026-12-06，u168）。
 *
 * ## 为什么必须单独记一列
 *
 * 定义改成「目录 + 版本」之后（`~/.diy2/flow/specs/<id>/<version>/spec.yaml`），
 * 「这条 run 用的是哪一版」就**无法从快照反推**：
 *   · `flow_runs.stages` 是 JSON，能算出内容，但算不出「它是第几版的拷贝」——
 *     两版可能只差一个字，也可能第 2 版被人手改回原样；
 *   · 用户明确要求「在运行时显示所用 spec 的版本」。
 *
 * 所以起 run / 推送 spec 时把版本号**写进这一列**，而不是每次去磁盘上猜。
 *
 * ## 为什么默认 0 而不是 NULL
 *
 * 0 = 「不知道 / 早于这个字段」（存量 run、或用了内置模版还没落盘的场景）。
 * 用 NULL 的话前端要和 undefined 区分两次，而这里 0 的语义是明确的「没有版本信息」。
 *
 * ## 存量 run 怎么办
 *
 * 不猜。老的 run 就是不知道自己是第几版 —— 它们的快照来自「当时的库/常量」，
 * 那两条路都没有版本概念。回填一个假版本号比留 0 更坏（会显示成「它在用 v1」，
 * 而实际可能根本不是 v1 的内容）。界面上 0 显示成 `—`。
 */
export const migration: Migration = {
    id: 'flow-runs-spec-version',
    title: 'flow_runs 记 spec 版本（run 页显示「用的哪一版」）',
    plan: {
        from: 'run 只知道 template_id（spec id），不知道是第几版',
        to: 'run 记 spec_version，界面能显示并据此判断「有没有新版可同步」',
        note: '存量 run 一律 0 = 版本未知（不猜）',
    },
    done: (rt) => {
        const cols = rt.db.prepare('PRAGMA table_info(flow_runs)').all() as { name?: string }[];
        return cols.some((col) => col.name === 'spec_version');
    },
    up: (rt) => {
        rt.db.exec(`
            ALTER TABLE flow_runs ADD COLUMN spec_version INTEGER NOT NULL DEFAULT 0;
        `);
    },
};
