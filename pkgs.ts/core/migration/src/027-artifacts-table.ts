import type { Migration } from './types.js';

/**
 * 新表：`artifacts` —— 产物清单（2026-11-28）。
 *
 * 为什么要它：实测当前库 1414 条人类发言里 **150 条（10.6%）在提链接 / lab / 端口**
 * （「给我链接」「弄完先看 lab 给链接」「lab 挂了重启一下」）。根因不是人爱问，是产物没归属：
 * 阶段文档只在 worktree 里（分支一删就打不开）、lab 只在一句话里（停了没人知道）、
 * commit 只在汇报里。消息是流水（压缩会吞、翻页会走），产物要能按名字找、要看它还活着没 ——
 * 两类东西寿命不同，必须分表。
 *
 * 为什么不写进 `003-create-tables`：那一步是「一次性建表」，已经跑过的库不会再跑；
 * 新表必须由**新的一步**加进来，否则老库（生产就是）永远没有这张表。
 *
 * 归属：`unit_id` 空串 = 房间级（整个任务共用的东西），否则指向 `task_units.id`。
 * `(entity_id, url)` 唯一 = 同一地址在一个房里只留一行（重复粘贴不堆）。
 */
export const migration: Migration = {
    id: 'artifacts-table',
    title: '新表：artifacts（产物：lab 地址 / 阶段文档 / PR / 截图）',
    plan: {
        from: '无',
        to: 'artifacts 表',
        note: '历史消息不回填（只记录从今往后识别到的产物）',
        rows: () => 0,
    },
    done: (rt) => rt.hasTable('artifacts'),
    up: (rt) => {
        rt.db.exec(`
            CREATE TABLE IF NOT EXISTS artifacts (
                id                TEXT PRIMARY KEY,
                entity_id         TEXT NOT NULL,
                unit_id           TEXT NOT NULL DEFAULT '',
                kind              TEXT NOT NULL,
                url               TEXT NOT NULL,
                label             TEXT NOT NULL DEFAULT '',
                status            TEXT NOT NULL DEFAULT 'live',
                source_message_id TEXT NOT NULL DEFAULT '',
                created_at        INTEGER NOT NULL,
                checked_at        INTEGER,
                UNIQUE (entity_id, url)
            );
            CREATE INDEX IF NOT EXISTS artifacts_unit ON artifacts(entity_id, unit_id);
        `);
    },
};
