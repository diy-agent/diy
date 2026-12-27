// flow-backfill.test.ts —— 老数据回填（批 24 · 复盘报告 #1/#2 的两个修正）：
//   · 旧 chat 类型的批不套任务流的第一步，标 `exempt`（不参与 flow）；
//   · 项目工作规范优先按旧 flow 的 scope（工作形式）对同名规范，不盲取第一个含该流的规范。
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type { FlowCatalog } from '@diy-agent/protocol';

import { backfillFlowTaskLevel, type FlowBackfillDb } from '../server/flow-backfill';

let home = '';

afterEach(async () => {
    if (home !== '') await rm(home, { recursive: true, force: true });
    home = '';
});

describe('flow-backfill（老数据回填）', () => {
    it('chat 批 → exempt（不是任务流第一阶段）；项目规范按旧 scope 匹配不是挑第一个', async () => {
        home = await mkdtemp(join(tmpdir(), 'flow-backfill-'));
        await writeFile(
            join(home, 'flows.json'),
            JSON.stringify({
                scopes: [{ id: 'fin', name: '金融' }],
                types: [
                    { id: 'dev', name: '开发', flowId: 'dev' },
                    { id: 'chat', name: '普通聊天', flowId: null },
                ],
                flows: [
                    {
                        id: 'dev',
                        name: 'WorkItem开发',
                        scope: 'fin',
                        steps: [
                            { id: 's1', title: 'S1' },
                            { id: 's2', title: 'S2' },
                        ],
                    },
                ],
            }),
        );

        const db = new DatabaseSync(join(home, 'diy2.db'));
        db.exec(`
            CREATE TABLE work_projects (id TEXT PRIMARY KEY, work_spec_id TEXT);
            CREATE TABLE work_tasks (id TEXT PRIMARY KEY, project_id TEXT, flow_id TEXT);
            CREATE TABLE work_batches (
                task_id TEXT, id TEXT, type TEXT, closed_at INTEGER, flow TEXT, updated_at INTEGER,
                PRIMARY KEY (task_id, id)
            );
            CREATE TABLE work_backfill (id TEXT PRIMARY KEY, at INTEGER);
            INSERT INTO work_projects (id, work_spec_id) VALUES ('p1', NULL);
            INSERT INTO work_tasks (id, project_id, flow_id) VALUES ('t1', 'p1', NULL);
        `);
        const insertBatch = db.prepare(
            'INSERT INTO work_batches (task_id, id, type, closed_at, flow, updated_at) VALUES (?,?,?,?,?,?)',
        );
        // 最近的批是 chat（任务 flow 由最近的「非 chat」批 type=dev 推导）
        insertBatch.run('t1', 'b-chat', 'chat', null, null, 300);
        insertBatch.run('t1', 'b-done', 'dev', null, JSON.stringify({ steps: { s1: { done: true } } }), 200);
        insertBatch.run('t1', 'b-new', 'dev', null, null, 100);

        const catalog: FlowCatalog = {
            // 顺序：default 在前、fin 在后 —— 旧代码按「第一个包含 dev 的规范」会挑 default
            specs: [
                { id: 'default', name: '默认规范', builtin: true, flows: ['dev'] },
                { id: 'fin', name: '金融规范', flows: ['dev'] },
            ],
            flows: [
                {
                    id: 'dev',
                    name: 'WorkItem开发',
                    builtin: true,
                    steps: [
                        { id: 's1', title: 'S1' },
                        { id: 's2', title: 'S2' },
                    ],
                },
            ],
        };

        const result = await backfillFlowTaskLevel(db as unknown as FlowBackfillDb, { home, catalog });
        expect(result.ran).toBe(true);
        expect(result.tasksWithFlow).toBe(1);

        const task = db.prepare('SELECT flow_id FROM work_tasks WHERE id = ?').get('t1') as { flow_id: string };
        expect(task.flow_id).toBe('dev');

        const spec = db.prepare('SELECT work_spec_id FROM work_projects WHERE id = ?').get('p1') as {
            work_spec_id: string | null;
        };
        expect(spec.work_spec_id).toBe('fin'); // 按 scope 匹配到 fin，不是挑第一个

        const flowOf = (id: string): unknown =>
            JSON.parse(
                (db.prepare('SELECT flow FROM work_batches WHERE task_id = ? AND id = ?').get('t1', id) as { flow: string })
                    .flow,
            );
        expect(flowOf('b-chat')).toEqual({ current: null, exempt: true });
        expect(flowOf('b-done')).toEqual({ current: 's2' });
        expect(flowOf('b-new')).toEqual({ current: 's1' });
        db.close();
    });
});
