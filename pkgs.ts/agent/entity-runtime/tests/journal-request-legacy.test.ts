// journal-request-legacy.test.ts —— 老的 `request` 记录只读，commit 会把它清掉。
//
// 2026-12-11 止血：请求摘要属于 OTel 观测，不再进会话日志。生产库里已经写了 1.4GB
// 的 `request` 记录（占会话日志 99%），而 `commit()` 每轮整份重写时还把它们当
// sidecar 逐条保留 —— 文件永远不缩小，一次轮末就是 6~9 秒全局冻结。
//
// 这条测试钉住新契约：
//   L1 解析器仍认老记录（迁移 / `inspect` 要能读历史）
//   L2 它不在 SIDECAR_TYPES 里 —— 下一次 commit 重写后一条都不留
//   L3 新数据没有写入入口（`SessionJournal` 上已经没有 `request()`）

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { createSessionJournal, parseJournal } from '../src/session-journal';

let dir: string | undefined;
afterEach(() => {
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
});

const LEGACY_REQUEST = JSON.stringify({
    type: 'request',
    at: '2026-12-11T13:37:20.538+0800',
    turn: 1,
    turnId: 'turn-legacy',
    bytes: 1234,
    segments: [{ kind: 'system', bytes: 900, hash: 'h1' }],
    fullText: { system: '老数据里的全文副本' },
});

describe('老 request 记录：可读、但 commit 后清掉', () => {
    it('L1 解析器仍认它（历史文件还能被 inspect / 迁移读）', () => {
        const records = parseJournal(`${LEGACY_REQUEST}\n`);
        expect(records).toHaveLength(1);
        expect(records[0]?.type).toBe('request');
    });

    it('L2 commit 整份重写后，request 一条不剩；usage / checkpoint 还在', () => {
        dir = mkdtempSync(join(tmpdir(), 'jreq-legacy-'));
        const file = join(dir, 'bot-x.jsonl');
        writeFileSync(
            file,
            [
                LEGACY_REQUEST,
                JSON.stringify({
                    type: 'usage',
                    at: '2026-12-11T13:37:20.600+0800',
                    turn: 1,
                    turnId: 'turn-legacy',
                    step: 0,
                    modelKey: 'p/m',
                    usage: { inputTokens: 10, outputTokens: 2 },
                }),
                JSON.stringify({
                    type: 'checkpoint',
                    at: '2026-12-11T13:37:20.700+0800',
                    turn: 1,
                    collapsed: 0,
                    logSeqs: {},
                    entries: [],
                }),
            ].join('\n') + '\n',
        );

        createSessionJournal(file).commit({
            turn: 1,
            collapsed: 0,
            logSeqs: {},
            entries: [],
            closedTurnId: 'turn-legacy',
        });

        const text = readFileSync(file, 'utf8');
        expect(text).not.toContain('"type":"request"');
        expect(text).toContain('"type":"usage"');
        expect(text).toContain('"type":"checkpoint"');
    });

    it('L3 写入入口已不存在（防止有人把它加回来）', () => {
        dir = mkdtempSync(join(tmpdir(), 'jreq-legacy-'));
        const journal = createSessionJournal(join(dir, 'bot-x.jsonl'));
        expect('request' in journal).toBe(false);
    });
});
