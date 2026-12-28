// workItems-context-chat.test.ts —— 房间注入的 `vars.workItems` 节（2026-12-28 全量 WorkItem 列表 + flow）。
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { TEST_PROJECT_ID, openTestStore } from './test-store';
import { BOT_A, makeChat } from './support/harness';
import type { Chat } from '@diy-agent/protocol';

const dirs: string[] = [];
function tmp(): string {
    const dir = mkdtempSync(join(tmpdir(), 'workitems-ctx-'));
    dirs.push(dir);
    return dir;
}
afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('房间注入的 workItems 节（全量 WorkItem 列表 + flow）', () => {
    it('有 WorkItem 时 system 里有 vars.workItems（items + counts；没有 batches）', async () => {
        const dir = tmp();
        const store = openTestStore(':memory:');
        store.saveTask({
            id: 't-ctx',
            title: '任务',
            projectId: TEST_PROJECT_ID,
            dir,
            status: 'open',
            closedAt: null,
        });
        store.saveWorkItem({ taskId: 't-ctx', workitem: '把账本改平', status: 'open' });
        const spec: Chat = { id: 't-ctx', type: 'task', botId: BOT_A.id, data: { title: '任务', projectId: TEST_PROJECT_ID, dir } };
        store.saveChat(spec as never);
        const h = await makeChat({ spec, store, cwd: dir, skillsRoot: join(dir, 'skills') });
        const estimate = await h.chat.nextRequestEstimate();
        const body = JSON.parse(estimate.text) as { system?: string };
        const sys = JSON.parse(body.system ?? '{}') as Record<string, { vars?: Record<string, unknown> }>;
        expect(sys['workItems']?.vars).toBeDefined();
        expect(JSON.stringify(sys['workItems']?.vars)).toContain('把账本改平');
        expect(sys).not.toHaveProperty('batches');
    });

    it('没有 WorkItem 时：workItems 节缺席（不造空壳）', async () => {
        const dir = tmp();
        const store = openTestStore(':memory:');
        store.saveTask({
            id: 't-empty',
            title: '空任务',
            projectId: TEST_PROJECT_ID,
            dir,
            status: 'open',
            closedAt: null,
        });
        const spec: Chat = { id: 't-empty', type: 'task', botId: BOT_A.id, data: { title: '空任务', projectId: TEST_PROJECT_ID, dir } };
        store.saveChat(spec as never);
        const h = await makeChat({ spec, store, cwd: dir, skillsRoot: join(dir, 'skills') });
        const estimate = await h.chat.nextRequestEstimate();
        const body = JSON.parse(estimate.text) as { system?: string };
        const sys = JSON.parse(body.system ?? '{}') as Record<string, { vars?: Record<string, unknown> }>;
        expect(sys['workItems']?.vars).toHaveProperty('hint');
    });
});
