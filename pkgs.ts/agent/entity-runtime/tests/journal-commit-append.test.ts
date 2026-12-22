// journal-commit-append.test.ts —— 轮末 commit 不再整份读 + 整份写（2026-12-11，u3）。
//
// 原来每轮 `commit()` 都是「读全文件 + parseJournal 全文件 + 原子重写全文件」。会话日志还是
// 1.4GB 时，一次轮末就是 6~9 秒的主线程冻结（`[diy2:lag]` 里单次 23 秒的源头）。
//
// 新契约：
//   1. 小文件：只 append 一条 checkpoint —— 不读、不解析。文件里可以有多条 checkpoint。
//   2. 大文件（≥ 8MB）：整份压缩一次（读 + 写），顺手清掉不在 sidecar 里的旧记录。
//   3. 无论几条 checkpoint，`replayJournal` 取**最后一条**，结果与「整份重写」逐条一致。

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { createSessionJournal, parseJournal } from '@diy-agent/agent/session-journal';

let dir: string | undefined;
afterEach(() => {
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
});

function tempFile(): string {
    dir = mkdtempSync(join(tmpdir(), 'jcommit-'));
    return join(dir, 'bot-x.jsonl');
}

const user = (text: string): { message: { role: 'user'; content: string }; turn: number } => ({
    message: { role: 'user', content: text },
    turn: 1,
});

const usageLine = (turn: number, turnId: string): string =>
    JSON.stringify({
        type: 'usage',
        at: '2026-12-11T13:00:00.000+0800',
        turn,
        turnId,
        step: 0,
        modelKey: 'p/m',
        usage: { inputTokens: 1, outputTokens: 1 },
    });

describe('轮末 commit：小文件只 append', () => {
    it('连续两轮 commit 后两条 checkpoint 都在，重放取最后一条', async () => {
        const file = tempFile();
        const journal = createSessionJournal(file);

        journal.commit({ turn: 1, collapsed: 0, logSeqs: {}, entries: [user('第一句')] });
        journal.commit({ turn: 2, collapsed: 0, logSeqs: {}, entries: [user('第一句'), user('第二句')] });

        const records = parseJournal(readFileSync(file, 'utf8'));
        expect(records.filter((record) => record.type === 'checkpoint')).toHaveLength(2);
        // 最后一条生效：旧快照里那句不会把第二轮的内容盖回去
        const loaded = journal.load();
        expect(loaded?.entries).toHaveLength(2);
        expect(loaded?.turn).toBe(2);
    });

    it('commit 之后继续 append，load 仍取最后一条 checkpoint（不重放旧的）', async () => {
        const file = tempFile();
        const journal = createSessionJournal(file);

        journal.commit({ turn: 1, collapsed: 0, logSeqs: {}, entries: [user('一')] });
        journal.begin({ turn: 2, turnId: 't2' });
        journal.append([user('二')]);

        // 轮还没收尾：只重放到最后 checkpoint + 增量 append（`turn.start` 不改快照的 turn，这是原有语义）
        expect(journal.load()?.entries).toHaveLength(2);
        journal.commit({ turn: 2, collapsed: 0, logSeqs: {}, entries: [user('一'), user('二')] });
        const records = parseJournal(readFileSync(file, 'utf8'));
        expect(records.filter((record) => record.type === 'checkpoint')).toHaveLength(2);
        expect(journal.load()?.entries).toHaveLength(2);
    });
});

describe('轮末 commit：文件超过阈值时整份压缩', () => {
    it('只剩一条 checkpoint，且已结算轮的 usage 被裁掉、未闭合轮的保留', async () => {
        const file = tempFile();
        const big = 'x'.repeat(9 * 1024 * 1024);
        writeFileSync(
            file,
            [
                usageLine(1, 't1'),
                JSON.stringify({
                    type: 'checkpoint',
                    at: '2026-12-11T12:00:00.000+0800',
                    turn: 1,
                    collapsed: 0,
                    logSeqs: {},
                    entries: [{ message: { role: 'user', content: big }, turn: 1 }],
                }),
                usageLine(2, 't2'), // 最后一条 checkpoint 之后 = 未闭合的轮，必须留
            ].join('\n') + '\n',
        );

        const journal = createSessionJournal(file);
        journal.commit({ turn: 2, collapsed: 0, logSeqs: {}, entries: [user('收尾')] });

        const records = parseJournal(readFileSync(file, 'utf8'));
        expect(records.filter((record) => record.type === 'checkpoint')).toHaveLength(1);
        const usages = records.filter((record) => record.type === 'usage');
        expect(usages.map((record) => (record as { turn: number }).turn)).toEqual([2]);
        // 压缩不该丢状态
        expect(journal.load()?.turn).toBe(2);
    });

    it('压缩前的重放结果与压缩后一致（条目 / 轮号 / 水位）', async () => {
        const file = tempFile();
        const big = 'x'.repeat(9 * 1024 * 1024);
        writeFileSync(
            file,
            JSON.stringify({
                type: 'checkpoint',
                at: '2026-12-11T12:00:00.000+0800',
                turn: 5,
                collapsed: 1,
                logSeqs: { chat: 12 },
                entries: [{ message: { role: 'user', content: big }, turn: 5 }],
            }) + '\n',
        );

        const journal = createSessionJournal(file);
        const before = journal.load();
        journal.commit({ turn: 6, collapsed: 1, logSeqs: { chat: 12 }, entries: before?.entries ?? [] });
        const after = journal.load();

        expect(after?.turn).toBe(6);
        expect(after?.collapsed).toBe(1);
        expect(after?.logSeqs['chat']).toBe(12);
        expect(after?.entries).toHaveLength(before?.entries.length ?? 0);
    });
});
