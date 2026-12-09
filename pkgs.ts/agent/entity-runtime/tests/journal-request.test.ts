// journal-request.test.ts —— 请求摘要进日志后**不会丢**（u142 的落盘保证）
//
// 真机验证反复看不到 `request` 记录，而 journal 明明在写（checkpoint 每次都有）。
// 这份测试把「写进去 / 读得回 / 压缩重写后还在」三件事在进程内钉死，
// 这样再排查就只剩「sink 到底有没有被调用」一个变量。

import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
    createMemorySessionJournal,
    createSessionJournal,
    parseJournal,
    sessionJournalPath,
} from '../src/session-journal';

let dir: string | undefined;
afterEach(() => {
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
});

function freshJournal(): { journal: ReturnType<typeof createSessionJournal>; file: string } {
    dir = mkdtempSync(join(tmpdir(), 'jreq-'));
    // ⚠️ 这个工厂收的是**文件路径**（不是目录）—— 传目录会让写入静默失败
    const file = join(dir, 'sessions', 'bot-x.jsonl');
    mkdirSync(join(dir, 'sessions'), { recursive: true });
    return { journal: createSessionJournal(file), file };
}

const RECORD = {
    turn: 7,
    turnId: 'turn-abc',
    bytes: 1234,
    at: 1700000000000,
    modelKey: 'p/m',
    segments: [
        { kind: 'system', bytes: 900, hash: 'h1' },
        { kind: 'messages', bytes: 334, hash: 'h2' },
    ],
};

describe('会话日志里的 request 记录', () => {
    it('写进去 → 读得回来（字段齐全）', () => {
        const { journal, file } = freshJournal();
        journal.request(RECORD);

        const records = parseJournal(
            // 直接读文件：走与生产完全相同的读路径
            readFileSync(file, 'utf8'),
        );
        const reqs = records.filter((r) => r.type === 'request');
        expect(reqs).toHaveLength(1);
        const req = reqs[0] as { turn: number; turnId: string; bytes: number; modelKey?: string };
        expect(req.turn).toBe(7);
        expect(req.turnId).toBe('turn-abc');
        expect(req.bytes).toBe(1234);
        expect(req.modelKey).toBe('p/m');
    });

    it('`request` 在 SIDECAR_TYPES 里：**commit 重写后仍然在**', () => {
        const { journal, file } = freshJournal();
        journal.begin({ turn: 7, turnId: 'turn-abc' });
        journal.request(RECORD);
        journal.commit({
            entries: [{ kind: 'chat', turn: 7, message: { role: 'user', content: 'hi' } } as never],
            turn: 7,
            collapsed: 0,
            logSeqs: {},
        });

        const records = parseJournal(readFileSync(file, 'utf8'));
        // 重写后 checkpoint 还在（新内容），request 也不能丢
        expect(records.some((r) => r.type === 'checkpoint')).toBe(true);
        expect(records.filter((r) => r.type === 'request')).toHaveLength(1);
    });

    it('多次请求按追加序保留（不覆盖）', () => {
        const { journal, file } = freshJournal();
        for (let i = 1; i <= 3; i += 1) {
            journal.request({ ...RECORD, turn: i, bytes: i * 100 });
        }
        const records = parseJournal(readFileSync(file, 'utf8'));
        const turns = records.filter((r) => r.type === 'request').map((r) => (r as { turn: number }).turn);
        expect(turns).toEqual([1, 2, 3]);
    });

    it('内存实现也支持（测试 / :memory: 库）', () => {
        // 与文件版语义一致：否则所有 makeRoom(':memory:') 的重启测试都测不到这条链路
        const journal = createMemorySessionJournal();
        expect(() => journal.request(RECORD)).not.toThrow();
    });
});
