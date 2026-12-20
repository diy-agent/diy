// store.test.ts —— AgentStore 两种策略的行为：memory 进程内 / file 落盘（tmp+rename 原子写）。

import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { createFileStore, createMemoryStore, type AgentStore } from '@diy-agent/agent-store';

const dirs: string[] = [];
afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const item = (id: string, at: number) => ({ id, at, type: 'chat' as const, text: id });

describe('AgentStore 端口（memory / file 两策略同一组断言）', () => {
    const strategies = (): Array<{ name: string; make: () => AgentStore }> => {
        const dir = mkdtempSync(join(tmpdir(), 'agent-store-'));
        dirs.push(dir);
        return [
            { name: 'memory', make: () => createMemoryStore() },
            { name: 'file', make: () => createFileStore({ dir }) },
        ];
    };

    for (const { name, make } of strategies()) {
        it(`${name}：append 补 seq，load 拿副本`, async () => {
            const store = make();
            await store.append('t1', [item('a', 1)]);
            await store.append('t1', [item('b', 2)]);
            const snap = await store.load('t1');
            expect(snap).toMatchObject({ threadId: 't1', seq: 2, running: false });
            expect(snap.items.map((it) => it.seq)).toEqual([1, 2]);
            snap.items.push({ id: 'c', at: 3, type: 'chat' });
            expect((await store.load('t1')).items).toHaveLength(2);
        });

        it(`${name}：saveState 合并状态，replace 整列替换，delete 删线程`, async () => {
            const store = make();
            await store.append('t2', [item('a', 1)]);
            await store.saveState?.('t2', { k: 1 });
            await store.saveState?.('t2', { j: 2 });
            expect((await store.load('t2')).state).toEqual({ k: 1, j: 2 });
            await store.replace?.('t2', [{ ...item('z', 9), seq: 9 }]);
            const replaced = await store.load('t2');
            expect(replaced.items.map((it) => it.id)).toEqual(['z']);
            expect(replaced.seq).toBe(9);
            await store.delete?.('t2');
            expect((await store.load('t2')).items).toEqual([]);
        });
    }

    it('file：落成 JSON 文件，重开同目录仍读得到（进程退不丢）', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'agent-store-'));
        dirs.push(dir);
        const first = createFileStore({ dir });
        await first.append('t3', [item('a', 1)]);
        const file = join(dir, 't3.json');
        expect(existsSync(file)).toBe(true);
        expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ threadId: 't3', seq: 1 });
        const second = createFileStore({ dir });
        expect((await second.load('t3')).items.map((it) => it.id)).toEqual(['a']);
    });
});
