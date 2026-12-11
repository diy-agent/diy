// raw-request-log.test.ts —— 原始请求体的落盘与取回（u49）。
//
// 判据：
//   R1 写一条 → 按 turnId+seq 取回，**逐字节相同**（含中文 / 换行）
//   R2 同一天写多条 → 各取各的（frame 偏移不串）
//   R3 找不到时说清为什么（没存 / 没有目录），不返回空内容
//   R4 文件被改过 ⇒ sha256 对不上，明说「被改过」，不当作原件
//   R5 索引在但数据文件没了 ⇒ 明说「被轮转删掉」

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { appendRawRequest, readRawRequest } from '../server/raw-request-log';

let dir: string;
const AT = new Date(2026, 11, 10, 12, 0, 0).getTime();

beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'diy2-raw-'));
});
afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
});

/** 写入是串行的（内部队列），测试里等它落完 */
async function flush(): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, 50));
}

const BODY = '{"model":"x","messages":[{"role":"user","content":"你好\\n世界"}]}';

describe('R1/R2 写与取', () => {
    it('逐字节取回（中文 / 转义 / 换行都不变）', async () => {
        appendRawRequest({ dir, at: AT, turnId: 'turn-1', seq: 1, url: 'https://api/x', method: 'POST', body: BODY });
        await flush();
        const got = await readRawRequest({ dir, turnId: 'turn-1', seq: 1 });
        expect(got.ok).toBe(true);
        if (!got.ok) return;
        expect(got.record.body).toBe(BODY);
        expect(got.record.bytes).toBe(Buffer.byteLength(BODY, 'utf8'));
        expect(got.record.url).toBe('https://api/x');
    });

    it('同一天多条各取各的（偏移不串）', async () => {
        const bodies = ['{"n":1}', '{"n":2,"pad":"' + 'x'.repeat(5000) + '"}', '{"n":3}'];
        bodies.forEach((body, index) => {
            appendRawRequest({ dir, at: AT, turnId: 'turn-2', seq: index + 1, url: 'u', method: 'POST', body });
        });
        await flush();
        for (const [index, body] of bodies.entries()) {
            const got = await readRawRequest({ dir, turnId: 'turn-2', seq: index + 1 });
            expect(got.ok).toBe(true);
            if (got.ok) expect(got.record.body).toBe(body);
        }
    });
});

describe('R3/R4/R5 找不到 / 被改 / 被删', () => {
    it('没有这个目录 ⇒ 说清还没存过', async () => {
        const got = await readRawRequest({ dir: join(dir, 'nope'), turnId: 'turn-x', seq: 1 });
        expect(got.ok).toBe(false);
        if (!got.ok) expect(got.reason).toContain('还没存过');
    });

    it('索引里没有这一条 ⇒ 说清没存 / 已轮转', async () => {
        appendRawRequest({ dir, at: AT, turnId: 'turn-3', seq: 1, url: 'u', method: 'POST', body: '{"a":1}' });
        await flush();
        const got = await readRawRequest({ dir, turnId: 'turn-3', seq: 9 });
        expect(got.ok).toBe(false);
        if (!got.ok) expect(got.reason).toContain('没有');
    });

    it('数据被改过 ⇒ 指纹对不上，不冒充原件', async () => {
        appendRawRequest({ dir, at: AT, turnId: 'turn-4', seq: 1, url: 'u', method: 'POST', body: '{"a":1}' });
        await flush();
        const day = '2026-12-10';
        // 改掉帧中间的一个字节（块数据里）：要么解不开，要么内容变了 ⇒ 都算「不是原件」。
        // 注意别只砍 checksum 尾巴 —— 内容块完整时 zstd 仍能解出原文，那不算被改。
        const file = join(dir, `${day}.jsonl.zst`);
        const bytes = readFileSync(file);
        bytes[bytes.length - 5] = bytes[bytes.length - 5]! ^ 0xff;
        writeFileSync(file, bytes);
        const got = await readRawRequest({ dir, turnId: 'turn-4', seq: 1 });
        expect(got.ok).toBe(false);
    });

    it('索引在、数据文件没了 ⇒ 说清被轮转删掉', async () => {
        appendRawRequest({ dir, at: AT, turnId: 'turn-5', seq: 1, url: 'u', method: 'POST', body: '{"a":1}' });
        await flush();
        const day = '2026-12-10';
        // 造一条「索引指向别的天」的记录，模拟按天轮转删了数据但索引还在
        writeFileSync(
            join(dir, `${day}.idx.jsonl`),
            `${JSON.stringify({ at: AT, turnId: 'turn-6', seq: 1, url: 'u', method: 'POST', bytes: 7, sha256: 'x', start: 0, end: 10 })}\n`,
        );
        rmSync(join(dir, `${day}.jsonl.zst`));
        const got = await readRawRequest({ dir, turnId: 'turn-6', seq: 1 });
        expect(got.ok).toBe(false);
        if (!got.ok) expect(got.reason).toContain('轮转');
    });
});
