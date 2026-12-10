import type { Migration } from './types.js';

/**
 * `room_read` → `entity_read`（2026-12-10，u239 的命名收口）。
 *
 * 表名是最后一批还在用「房间」的词 —— 但它的键**本来就是领域 id**（`entity_id`），
 * 语义一直是「这个领域我看到第几条」。改名零行为变化，只是别让旧词继续在库里躺着。
 *
 * 判据：`room_read` 不在、`entity_read` 在。老库（`createSchema` 当年建的是 `room_read`）
 * 走一次 `ALTER TABLE ... RENAME`；新库直接就是 `entity_read`，这条是空操作。
 */
export const migration: Migration = {
    id: 'read-rename',
    title: 'room_read 改名 entity_read（未读水位）',
    plan: {
        from: '`room_read(entity_id, last_read_seq, updated_at)`',
        to: '`entity_read`：同一个表、同一个键（键本来就是领域 id）',
        note: '纯改名，行为零变化',
        detail: (rt): string =>
            !rt.hasTable('room_read') ? '没有 room_read（已经改过或新库）' : '把 room_read 改名成 entity_read',
    },
    done: (rt): boolean => !rt.hasTable('room_read') && rt.hasTable('entity_read'),
    up: (rt): void => {
        if (!rt.hasTable('room_read')) return;
        rt.transaction(() => {
            if (rt.hasTable('entity_read')) {
                // 两张都在（理论上不该发生）：把行并过去再删老表
                rt.db.exec(`
                    INSERT INTO entity_read (entity_id, last_read_seq, updated_at)
                        SELECT entity_id, last_read_seq, updated_at FROM room_read
                        WHERE true
                        ON CONFLICT(entity_id) DO UPDATE SET
                            last_read_seq = MAX(entity_read.last_read_seq, excluded.last_read_seq),
                            updated_at = MAX(entity_read.updated_at, excluded.updated_at);
                    DROP TABLE room_read;
                `);
                rt.log('entity_read 已存在：水位按 MAX 合并，room_read 删除');
                return;
            }
            rt.db.exec('ALTER TABLE room_read RENAME TO entity_read');
            rt.log('room_read → entity_read（纯改名）');
        });
    },
};
