import type { Migration } from './types.js';

/**
 * 房间的生命周期状态（2026-12-03）：`active / paused / stopped`。
 *
 * 为什么是**房间**的能力而不是工作流的：暂停、停止这两个词跟容器本身绑定 ——
 * 谁都不该在工作流的代码里教通用 room 怎么恢复。工作流只是「把房间设成 paused」，
 * 重启续跑时 room 按自己的状态决定投不投，逻辑留在它该在的那一层。
 *
 * 缺省（没有行）= active：老库、普通房间都不需要写一行。
 */
export const migration: Migration = {
    id: 'room-status',
    title: 'room_status 表（active / paused / stopped）',
    plan: {
        from: '房间没有生命周期状态，重启后一律续跑',
        to: '每个房间可标记 paused / stopped；续跑按它甄别',
        note: '幂等：表存在就跳过；没有行的房间按 active 处理',
    },
    done: (rt) => rt.hasTable('room_status'),
    up: (rt) => {
        rt.db.exec(
            'CREATE TABLE IF NOT EXISTS room_status (entity_id TEXT PRIMARY KEY, status TEXT NOT NULL, updated_at INTEGER NOT NULL)',
        );
    },
};
