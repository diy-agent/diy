// async-store.test.ts —— 异步 Store 门面（u11）：inline（同进程）与 isolated（子进程托管）两种模式。
//
// 钉四件事：
//   · inline：方法返回 Promise，结果 / 报错与 sync openStore 同口径；`store.db` 是异步端口；
//   · isolated：sync Store 跑在 fork 出来的子进程里 —— 方法调用 / SessionLog / 裸 SQL / 账本事件
//     全部跨 IPC，数据真落到文件（关掉重开还在）；
//   · 报错跨进程不丢文案（message 原样回来）；
//   · onLedgerChange 在 isolated 下也能桥回主进程。

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import { openAsyncStore } from '../src/async-store';
import type { TaskInput } from '../src/db';

const dir = mkdtempSync(join(tmpdir(), 'diy2-async-store-'));
afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
});

const project = { id: 'proj:test', name: '测试项目', workspace: null, createdAt: 0 };

function taskInput(id: string, projectId = 'proj:test'): TaskInput {
    return { id, title: id, projectId, workspace: null, status: 'open', closedAt: null };
}

async function until(check: () => boolean, ms = 3000): Promise<void> {
    const started = Date.now();
    while (!check()) {
        if (Date.now() - started > ms) throw new Error('等待超时');
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
}

describe('openAsyncStore（inline）', () => {
    it('方法返回 Promise；store.db 是异步端口；报错以 reject 回来', async () => {
        const store = await openAsyncStore(':memory:');
        await store.saveProject(project);
        await store.saveTask(taskInput('task:1'));
        expect((await store.listTasks()).map((task) => task.id)).toEqual(['task:1']);

        const row = (await store.db.prepare('SELECT COUNT(*) AS n FROM work_tasks').get()) as { n: number };
        expect(Number(row.n)).toBe(1);

        await expect(store.saveTask(taskInput('task:2', 'proj:missing'))).rejects.toThrow(/不存在/);
        await store.close();
    });

    it('只读查询口（reads）也能 await（同进程）', async () => {
        const store = await openAsyncStore(':memory:');
        await store.saveProject(project);
        await store.saveTask(taskInput('task:1'));
        expect(await store.reads.turnRequests({ chatId: 'task:1' })).toEqual([]);
        expect((await store.reads.usageSummary({ groupBy: 'day' })).total.turns).toBe(0);
        await store.close();
    });
});

describe('openAsyncStore（isolated）', () => {
    it('子进程托管 sync Store：方法 / SessionLog / 裸 SQL / 账本事件都走 IPC，数据落文件', async () => {
        const file = join(dir, 'store.db');
        const seen: string[] = [];
        const store = await openAsyncStore(file, { isolated: true, onLedgerChange: (taskId) => seen.push(taskId) });

        await store.saveProject(project);
        await store.saveTask(taskInput('task:1'));
        expect((await store.listTasks()).map((task) => task.id)).toEqual(['task:1']);

        await store.saveRequirement({ taskId: 'task:1', requirement: '需求 1', status: 'open' });
        expect((await store.listRequirements('task:1')).map((item) => item.requirement)).toEqual(['需求 1']);
        await until(() => seen.includes('task:1'));

        // SessionLog 句柄（方法挂 IPC）
        expect(await store.sessionJournal('bot:x').load()).toBeUndefined();

        // store.db 裸 SQL 也打到同一个子进程连接
        const row = (await store.db.prepare('SELECT COUNT(*) AS n FROM work_tasks').get()) as { n: number };
        expect(Number(row.n)).toBe(1);

        // 只读查询口（reads）：在子进程里对着同一条连接整段跑完，结果跨 IPC 回来
        expect(await store.reads.turnRequests({ chatId: 'task:1' })).toEqual([]);
        expect((await store.reads.usageSummary({ groupBy: 'day' })).total.turns).toBe(0);

        // 报错跨进程保留文案
        await expect(store.saveTask(taskInput('task:2', 'proj:missing'))).rejects.toThrow(/不存在/);

        await store.close();

        // 关掉重开：数据真写进了文件（不是只在子进程内存里）
        const again = await openAsyncStore(file, { isolated: true });
        expect((await again.listTasks()).map((task) => task.id)).toEqual(['task:1']);
        await again.close();
    });
});
