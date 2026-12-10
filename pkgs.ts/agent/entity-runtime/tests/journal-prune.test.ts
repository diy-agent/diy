// journal-prune.test.ts —— 会话日志里 fullText 的体积闸门（u50）。
//
// 判据：
//   P1 低于上限 ⇒ 一条都不动（不因为「有 fullText」就重写文件）
//   P2 超过上限 ⇒ 只留最近 KEEP(20) 条的 fullText，其余摘掉；**其余字段与条数不变**
//   P3 摘掉的记录仍然算得出摘要（segments / bytes 都在）—— 差异不因此失灵

import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createSessionJournal } from '../src/session-journal';

let dir: string;
let file: string;

beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'diy2-prune-'));
    file = join(dir, 'bot-1.jsonl');
});
afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    delete process.env.DIY2_JOURNAL_MAX_BYTES;
});

function lines(): Record<string, unknown>[] {
    return readFileSync(file, 'utf8')
        .split('\n')
        .filter((line) => line.trim() !== '')
        .map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe('P1/P2/P3 fullText 体积闸门', () => {
    it('P1 小文件不动；P2 超上限只留最近 KEEP 条；P3 摘要字段都在', () => {
        const journal = createSessionJournal(file);
        const big = 'x'.repeat(2000);
        // 先小文件：写 3 条，一条都不该被摘
        for (let i = 1; i <= 3; i += 1) {
            journal.request({
                turn: i,
                turnId: `turn-${String(i)}`,
                segments: [{ kind: 'system', bytes: 10, hash: 'h' }],
                bytes: 2000,
                at: Date.now(),
                fullText: { system: big },
            });
        }
        expect(lines().filter((record) => record['fullText'] !== undefined)).toHaveLength(3);

        // 把上限压到很小：下一次写入触发闸门
        process.env.DIY2_JOURNAL_MAX_BYTES = '1000';
        for (let i = 4; i <= 25; i += 1) {
            journal.request({
                turn: i,
                turnId: `turn-${String(i)}`,
                segments: [{ kind: 'system', bytes: 10, hash: 'h' }],
                bytes: 2000,
                at: Date.now(),
                fullText: { system: big },
            });
        }
        const kept = lines();
        const withText = kept.filter((record) => record['fullText'] !== undefined);
        expect(withText).toHaveLength(20);
        // 留下的必须是**最新**那 20 条
        expect(withText.map((record) => record['turnId'])).toEqual(
            Array.from({ length: 20 }, (_, index) => `turn-${String(index + 6)}`),
        );
        // P3 被摘掉的那些，摘要与字节仍在
        const oldest = kept[0]!;
        expect(oldest['fullText']).toBeUndefined();
        expect(oldest['segments']).toHaveLength(1);
        expect(oldest['bytes']).toBe(2000);
        expect(statSync(file).size).toBeGreaterThan(0);
    });
});
