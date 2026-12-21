// trace-disk.test.ts —— 执行视图的「内存里没有就去读盘」那一半（u51）。
//
// 真机现场（2026-12-11）：生产实例 5192 打开这个房间的执行视图 → 「这个房间内存里没有
// 执行记录」，而同一时刻 `~/.diy2/log/trace/2026-12-1*.jsonl` 里有这个房间 345 条 span。
// 成因都是正常的（实例重启 / 被别的房间挤出 500 条窗口），但**不该等于看不到**。
//
// 判据（对应 u51 的验收）：
//   D1 只留这个房间的 span（实例上同时有多个房间在跑）
//   D2 按 `at` 排序后取尾部 limit 条（文件里是按结束时刻写的，顺序不可信）
//   D3 seq 取负数且递增 —— 盘上的老账永远排在内存里的新 span 前面（合并去重靠 seq）
//   D4 损坏 / 半行 / 目录不存在都不抛，能读到多少给多少
//   D5 文件数有上限（只读最近几个日文件，不扫全目录）

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { DEFAULT_FILES, DEFAULT_LIMIT, DEFAULT_MAX_BYTES, recentSpansFromDisk } from '../server/trace-disk';

const CHAT = 'chat-a';
const OTHER = 'chat-b';

let home: string;

beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'diy2-trace-disk-'));
    mkdirSync(join(home, 'log', 'trace'), { recursive: true });
});

afterEach(() => {
    rmSync(home, { recursive: true, force: true });
});

function span(at: string, name: string, chat: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        at,
        trace_id: 't'.repeat(32),
        span_id: `s-${name}-${at}`,
        name,
        duration_ms: 1,
        status: 'unset',
        attrs: { 'gen_ai.conversation.id': chat },
        ...extra,
    };
}

function writeDay(day: string, spans: Record<string, unknown>[]): void {
    writeFileSync(join(home, 'log', 'trace', `${day}.jsonl`), spans.map((s) => JSON.stringify(s)).join('\n'));
}

describe('recentSpansFromDisk', () => {
    it('D1 只留这个房间的 span（别的房间一条都不给）', () => {
        writeDay('2026-12-11', [
            span('2026-12-11T10:00:00.000+0800', 'diy2.turn', CHAT),
            span('2026-12-11T10:00:01.000+0800', 'diy2.llm.request', OTHER),
            span('2026-12-11T10:00:02.000+0800', 'diy2.tool.bash', CHAT),
        ]);
        const result = recentSpansFromDisk({
            limit: DEFAULT_LIMIT,
            files: DEFAULT_FILES,
            maxBytes: DEFAULT_MAX_BYTES,
            home,
            chatId: CHAT,
        });
        expect(result.spans.map((s) => s.name)).toEqual(['diy2.turn', 'diy2.tool.bash']);
    });

    it('D1b 也认 `diy2.room.id`（老 span 未必带 gen_ai.conversation.id）', () => {
        writeFileSync(
            join(home, 'log', 'trace', '2026-12-11.jsonl'),
            JSON.stringify({
                at: '2026-12-11T10:00:00.000+0800',
                trace_id: 't'.repeat(32),
                span_id: 'x',
                name: 'diy2.rpc',
                duration_ms: 0,
                status: 'unset',
                attrs: { 'diy2.room.id': CHAT },
            }),
        );
        expect(
            recentSpansFromDisk({
                limit: DEFAULT_LIMIT,
                files: DEFAULT_FILES,
                maxBytes: DEFAULT_MAX_BYTES,
                home,
                chatId: CHAT,
            }).spans,
        ).toHaveLength(1);
    });

    it('D2 按 at 排序后取尾部 limit 条', () => {
        writeDay('2026-12-11', [
            span('2026-12-11T10:00:03.000+0800', 'third', CHAT),
            span('2026-12-11T10:00:01.000+0800', 'first', CHAT),
            span('2026-12-11T10:00:02.000+0800', 'second', CHAT),
        ]);
        const all = recentSpansFromDisk({
            limit: DEFAULT_LIMIT,
            files: DEFAULT_FILES,
            maxBytes: DEFAULT_MAX_BYTES,
            home,
            chatId: CHAT,
        });
        expect(all.spans.map((s) => s.name)).toEqual(['first', 'second', 'third']);
        const tail = recentSpansFromDisk({
            files: DEFAULT_FILES,
            maxBytes: DEFAULT_MAX_BYTES,
            home,
            chatId: CHAT,
            limit: 2,
        });
        expect(tail.spans.map((s) => s.name)).toEqual(['second', 'third']);
    });

    it('D3 seq 取负数且递增：盘上的永远排在内存里的（正数 seq）前面', () => {
        writeDay('2026-12-11', [
            span('2026-12-11T10:00:01.000+0800', 'a', CHAT),
            span('2026-12-11T10:00:02.000+0800', 'b', CHAT),
        ]);
        const { spans } = recentSpansFromDisk({
            limit: DEFAULT_LIMIT,
            files: DEFAULT_FILES,
            maxBytes: DEFAULT_MAX_BYTES,
            home,
            chatId: CHAT,
        });
        expect(spans.map((s) => s.seq)).toEqual([-2, -1]);
        // 与内存环的 1..N 不撞：合并后新 span 一定排在后面
        expect(Math.max(...spans.map((s) => s.seq))).toBeLessThan(1);
    });

    it('D2b 跨时区偏移的文件也能按真实时间排（字符串序会排错）', () => {
        writeDay('2026-12-11', [
            // 02:00 +0800 == 18:00 UTC 前一天；字符串序会把它排在 17:00Z 之前，真实时间在之后
            span('2026-12-11T02:00:00.000+0800', 'later', CHAT),
            span('2026-12-10T17:00:00.000+0000', 'earlier', CHAT),
        ]);
        const { spans } = recentSpansFromDisk({
            limit: DEFAULT_LIMIT,
            files: DEFAULT_FILES,
            maxBytes: DEFAULT_MAX_BYTES,
            home,
            chatId: CHAT,
        });
        expect(spans.map((s) => s.name)).toEqual(['earlier', 'later']);
    });

    it('D4 坏行 / 半行 / 目录不存在都不抛', () => {
        writeFileSync(
            join(home, 'log', 'trace', '2026-12-11.jsonl'),
            `${JSON.stringify(span('2026-12-11T10:00:01.000+0800', 'ok', CHAT))}\n{"at":"2026-12-11T10:00:02`,
        );
        expect(
            recentSpansFromDisk({
                limit: DEFAULT_LIMIT,
                files: DEFAULT_FILES,
                maxBytes: DEFAULT_MAX_BYTES,
                home,
                chatId: CHAT,
            }).spans,
        ).toHaveLength(1);
        const empty = recentSpansFromDisk({
            limit: DEFAULT_LIMIT,
            files: DEFAULT_FILES,
            maxBytes: DEFAULT_MAX_BYTES,
            home: join(home, 'nope'),
            chatId: CHAT,
        });
        expect(empty.spans).toEqual([]);
        expect(empty.stats.files).toBe(0);
    });

    it('D5 只读最近的文件（files 上限），且 stats 说清读了多少', () => {
        writeDay('2026-12-09', [span('2026-12-09T10:00:00.000+0800', 'old', CHAT)]);
        writeDay('2026-12-10', [span('2026-12-10T10:00:00.000+0800', 'mid', CHAT)]);
        writeDay('2026-12-11', [span('2026-12-11T10:00:00.000+0800', 'new', CHAT)]);
        const result = recentSpansFromDisk({
            limit: DEFAULT_LIMIT,
            maxBytes: DEFAULT_MAX_BYTES,
            home,
            chatId: CHAT,
            files: 2,
        });
        expect(result.spans.map((s) => s.name)).toEqual(['mid', 'new']);
        expect(result.stats.files).toBe(2);
        expect(result.stats.bytes).toBeGreaterThan(0);
        expect(result.stats.scanned).toBeGreaterThanOrEqual(2);
    });

    it('D6 轮转出来的 `.jsonl.1` 也要读，而且当天的 `.jsonl` 排在 .1 前面（新的优先）', () => {
        writeFileSync(
            join(home, 'log', 'trace', '2026-12-11.jsonl'),
            JSON.stringify(span('2026-12-11T11:00:00.000+0800', 'newest', CHAT)),
        );
        writeFileSync(
            join(home, 'log', 'trace', '2026-12-11.jsonl.1'),
            JSON.stringify(span('2026-12-11T09:00:00.000+0800', 'rotated', CHAT)),
        );
        // files=1 只取一份时，该拿当前那份（.jsonl），不是字典序更大的 .jsonl.1
        const one = recentSpansFromDisk({
            limit: DEFAULT_LIMIT,
            maxBytes: DEFAULT_MAX_BYTES,
            home,
            chatId: CHAT,
            files: 1,
        });
        expect(one.spans.map((s) => s.name)).toEqual(['newest']);
        // files=2 两份都读（以前只看 *.jsonl，轮转走的那份一条都看不到）
        const both = recentSpansFromDisk({
            limit: DEFAULT_LIMIT,
            maxBytes: DEFAULT_MAX_BYTES,
            home,
            chatId: CHAT,
            files: 2,
        });
        expect(both.spans.map((s) => s.name)).toEqual(['rotated', 'newest']);
        expect(both.stats.files).toBe(2);
    });
});
