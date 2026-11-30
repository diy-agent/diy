import type { Migration } from './types.js';

/**
 * 补列：`artifacts.title` —— 产物的**一句话短描述**（2026-11-30 用户）。
 *
 * 「产物应该有一个描述/title 之类的字段进行一个几个字短句描述他是干啥的」——
 * 现在的 `label` 是从地址里截出来的（`2026-11-30-workflow-run-states.html`），
 * 人看不出这条产物是干啥的，得点开才知道。`label` 继续当「文件名」，`title` 才是给人看的短句。
 *
 * 存量行留空串 = 界面回退到 `label`（没有的东西不硬造）。
 */
export const migration: Migration = {
    id: 'artifact-title',
    title: '补列：artifacts.title（产物的一句话短描述）',
    plan: {
        from: 'artifacts',
        to: '+ title',
        note: '空串 = 没写，界面回退到 label（从地址截出来的文件名）',
        rows: (rt) =>
            rt.hasTable('artifacts')
                ? (rt.db.prepare('SELECT COUNT(*) AS n FROM artifacts').get() as { n: number }).n
                : -1,
    },
    done: (rt) => rt.columns('artifacts').has('title'),
    up: (rt) => {
        rt.db.exec("ALTER TABLE artifacts ADD COLUMN title TEXT NOT NULL DEFAULT ''");
    },
};
