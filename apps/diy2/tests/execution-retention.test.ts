// execution-retention.test.ts —— server 侧：DB 清理 + 盘上 tool 文件清理（#15）。
import { existsSync, mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';
import { openStore } from '@diy-agent/entity-runtime';

import {
    DEFAULT_CONTENT_RETENTION,
    startRetentionSweep,
    sweepExecutionRetention,
} from '../server/retention';

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date(2026, 11, 17, 12, 0, 0).getTime();

function seedOldTask(store: ReturnType<typeof openStore>, id: string, closedAt: number): void {
    store.saveProject({ id: 'proj:p', name: 'p', workspace: null, createdAt: 0 });
    store.db
        .prepare(
            'INSERT INTO work_tasks (id, number, title, summary, body, project_id, workspace, status, closed_at, pinned_at, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
        )
        .run(id, 1, id, '', '', 'proj:p', null, 'closed', closedAt, null, closedAt, closedAt);
}

describe('#15 执行内容清理（server）', () => {
    it('已过 tool 保留期的 chat：删 runs/tool/<日>/<chat>/ 与旧 toolout 文件；新目录/新文件留着', async () => {
        const home = mkdtempSync(join(tmpdir(), 'exec-retention-'));
        const store = openStore(':memory:');
        try {
            seedOldTask(store, 'task-old', NOW - 40 * DAY);
            store.appendItem('task-old', {
                id: 't-1',
                seq: 0,
                turnId: 't1',
                type: 'tool',
                at: NOW - 40 * DAY,
                status: 'done',
                data: { name: 'bash', state: 'ok' },
            });

            mkdirSync(join(home, 'runs', 'tool', '2026-11-01', 'task-old'), { recursive: true });
            writeFileSync(join(home, 'runs', 'tool', '2026-11-01', 'task-old', 't-1.txt'), 'old');
            mkdirSync(join(home, 'runs', 'tool', '2026-11-01', 'task-live'), { recursive: true });
            writeFileSync(join(home, 'runs', 'tool', '2026-11-01', 'task-live', 't-2.txt'), 'keep');
            mkdirSync(join(home, 'toolout'), { recursive: true });
            const oldFile = join(home, 'toolout', 'old.txt');
            const newFile = join(home, 'toolout', 'new.txt');
            writeFileSync(oldFile, 'old');
            writeFileSync(newFile, 'new');
            const oldAt = new Date(NOW - 40 * DAY);
            utimesSync(oldFile, oldAt, oldAt);

            const result = await sweepExecutionRetention({
                home,
                store,
                policy: { archiveIdleDays: 30, toolKeepDays: 30, sweepIntervalHours: 24 },
                now: () => NOW,
            });

            expect(result.toolPurgedChatIds).toEqual(['task-old']);
            expect(result.toolEntries).toBe(1);
            expect(result.toolDirsRemoved).toBe(1);
            expect(existsSync(join(home, 'runs', 'tool', '2026-11-01', 'task-old'))).toBe(false);
            expect(existsSync(join(home, 'runs', 'tool', '2026-11-01', 'task-live', 't-2.txt'))).toBe(true);
            expect(result.legacyTooloutRemoved).toBe(1);
            expect(existsSync(oldFile)).toBe(false);
            expect(existsSync(newFile)).toBe(true);
        } finally {
            store.db.close();
        }
    });

    it('默认策略：归档 30 天 / tool 留 30 天 / 24h 扫一次；startRetentionSweep 立即跑并可停', async () => {
        expect(DEFAULT_CONTENT_RETENTION).toEqual({
            archiveIdleDays: 30,
            toolKeepDays: 30,
            sweepIntervalHours: 24,
        });
        let calls = 0;
        const stop = startRetentionSweep({
            sweep: async () => {
                calls += 1;
                return {
                    archivedChats: 0,
                    reasoningEntries: 0,
                    reasoningMessages: 0,
                    reasoningParts: 0,
                    toolEntries: 0,
                    toolPurgedChatIds: [],
                    toolDirsRemoved: 0,
                    legacyTooloutRemoved: 0,
                    cancelled: false,
                };
            },
            intervalHours: 24,
        });
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(calls).toBe(1);
        stop();
    });
});
