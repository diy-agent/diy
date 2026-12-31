// tests/journal-writer.test.ts —— Work 级日志的作者（Work #304 u1）。
//
// 背景：worker 核对历史时把 owner 写的 v2/v3 定案 journal 当成了自己的待办 ——
// 当时 `vars.journal` 每条只有 {at, kind, text}，看不出哪条是谁写的。
// 现在 `work_journal.writer` 存写它的 bot id（或 human / system 记号），上下文每条带 writer：
// 自己写的显示自己的名字，别的 bot 写的标「他人写（名字）」，存量（没记作者）标「他人写」。

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type { Chat } from '@diy-agent/agent';
import { BOT_A, BOT_B, makeChat } from './support/harness';
import { openTestStore } from './test-store';

const dirs: string[] = [];
function tmp(): string {
    const dir = mkdtempSync(join(tmpdir(), 'entity-journal-writer-'));
    dirs.push(dir);
    return dir;
}
afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('work_journal.writer：日志作者', () => {
    it('appendJournal 存 writer（不传就不带键）；journalOf 读得回来', () => {
        const store = openTestStore(':memory:');
        const first = store.appendJournal('w1', { kind: 'decision', text: '我说的', writer: BOT_A.id });
        expect(first.writer).toBe(BOT_A.id);
        const legacy = store.appendJournal('w1', { kind: 'progress', text: '老日志' });
        expect('writer' in legacy).toBe(false);
        // journalOf 时间正序：先插入的在前
        expect(store.journalOf('w1', 10).map((row) => row.writer)).toEqual([BOT_A.id, undefined]);
    });

    it('vars.journal 每条带 writer：自己显示名字 / 别家 bot 标「他人写（名字）」/ 存量标「他人写」', async () => {
        const dir = tmp();
        mkdirSync(dir, { recursive: true });
        const store = openTestStore(':memory:');
        const projectId = 'proj:journal-writer';
        const spec: Chat = {
            id: projectId,
            type: 'project',
            botId: BOT_A.id,
            data: { name: 'diy', dir },
        };
        store.saveChat(spec as never);
        store.saveWork({
            id: 'w-journal',
            title: '写日志的 Work',
            projectId,
            dir: null,
            status: 'open',
            closedAt: null,
        });
        store.appendJournal('w-journal', { kind: 'decision', text: '我说的', writer: BOT_A.id });
        store.appendJournal('w-journal', { kind: 'decision', text: 'notes 说的', writer: BOT_B.id });
        store.appendJournal('w-journal', { kind: 'progress', text: '老数据无作者' });

        const h = await makeChat({ spec, store, cwd: dir });
        const estimate = await h.chat.nextRequestEstimate();
        const body = JSON.parse(estimate.text) as { system?: string };
        const sys = JSON.parse(body.system ?? '{}') as Record<
            string,
            // Work #328 u1：entries 是 map（键 = seq），不是数组
            { vars?: { entries?: Record<string, { text: string; writer?: string }> } }
        >;
        const entries = Object.values(sys['journal']?.vars?.entries ?? {});
        const writerOf = new Map(entries.map((entry) => [entry.text, entry.writer] as const));

        // 自己（BOT_A，名字 = diy）写的 → 显示自己的名字
        expect(writerOf.get('我说的')).toBe('diy');
        // 别的 bot 写的 → 标「他人写（它的名字）」
        expect(writerOf.get('notes 说的')).toBe('他人写（notes）');
        // 存量没有作者 → 不认领成自己的：「他人写」
        expect(writerOf.get('老数据无作者')).toBe('他人写');
        // 每条都必须有 writer 字段
        expect(entries.every((entry) => typeof entry.writer === 'string' && entry.writer !== '')).toBe(true);
    });
});
