// content-store.test.ts —— 正文仓（##75）：去重、manifest、diff 比 hash、5GB 滚动淘汰。
//
// 这套东西的价值全在「文件到底落了什么」上，所以不 mock 文件系统：真写临时目录、真读回来。

import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
    blobsDirOf,
    contentDirOf,
    diffSegments,
    listSteps,
    loadContentConfig,
    readBlob,
    readManifest,
    recordRequest,
    requestsDirOf,
    segmentsOfBody,
    summarizeContentSweep,
    sweepContent,
} from '../src/content-store';

let home: string;

beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'diy2-content-'));
});

afterEach(() => {
    rmSync(home, { recursive: true, force: true });
});

/** 造一份 openai 形状的请求体 */
function bodyOf(messages: { role: string; content: string }[], system = 'SYS-PROMPT'): string {
    return JSON.stringify({
        model: 'test-model',
        system,
        messages,
        tools: [{ type: 'function', function: { name: 'read', description: '读文件' } }],
    });
}

/** 等写队列落地（写是旁路，测试里轮询到位就够） */
async function settle(turnId: string, count: number): Promise<void> {
    await expect
        .poll(async () => (await listSteps(home, turnId)).length, { timeout: 5_000 })
        .toBe(count);
}

function blobFiles(): string[] {
    const root = blobsDirOf(home);
    const out: string[] = [];
    let shards: string[] = [];
    try {
        shards = readdirSync(root);
    } catch {
        return out;
    }
    for (const shard of shards) {
        for (const name of readdirSync(join(root, shard))) out.push(join(root, shard, name));
    }
    return out;
}

describe('S1 拆段与去重', () => {
    it('system / 每条消息 / tools 各一段，非 JSON 整份当 raw', () => {
        const { segments } = segmentsOfBody(bodyOf([{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }]));
        const roles = segments.map((s) => `${s.role}${s.label === undefined ? '' : `:${s.label}`}`);
        expect(roles).toEqual(['system', 'message:user', 'message:assistant', 'tools']);

        const raw = segmentsOfBody('not json at all');
        expect(raw.segments).toEqual([{ role: 'raw', text: 'not json at all' }]);
    });

    it('同一条消息在两次请求里只落一个 blob（**这就是去重**）', async () => {
        const history = [{ role: 'user', content: '同一句话' }];
        recordRequest(home, { at: Date.now(), turnId: 't1', seq: 1, url: 'u', method: 'POST', body: bodyOf(history) });
        recordRequest(home, {
            at: Date.now(),
            turnId: 't1',
            seq: 2,
            url: 'u',
            method: 'POST',
            body: bodyOf([...history, { role: 'assistant', content: '新回复' }]),
        });
        await settle('t1', 2);

        // system + user 各一份 + tools 一份 + assistant 一份 = 4
        expect(blobFiles()).toHaveLength(4);
        // 第二次请求比第一次多一条消息，但只多了 1 个 blob
        const steps = await listSteps(home, 't1');
        expect(steps).toHaveLength(2);
    });

    it('system 的分节在落盘时就算好（u16）：两种存法都带 chunks', async () => {
        const system = '前言\nhelp:\nabout: x\nvars:\ntask: t\n';
        // ① 顶层 system 字段；② OpenAI 形状（system 在 messages[0]）
        recordRequest(home, { at: Date.now(), turnId: 't3', seq: 1, url: 'u', method: 'POST', body: JSON.stringify({ model: 'm', system, messages: [{ role: 'user', content: 'hi' }] }) });
        recordRequest(home, { at: Date.now(), turnId: 't4', seq: 1, url: 'u', method: 'POST', body: JSON.stringify({ model: 'm', messages: [{ role: 'system', content: system }, { role: 'user', content: 'hi' }] }) });
        await settle('t3', 1);
        await settle('t4', 1);

        for (const turnId of ['t3', 't4']) {
            const [entry] = await listSteps(home, turnId);
            const manifest = await readManifest(home, dayOf(entry!.at), entry!);
            const systemSeg = manifest!.segments.find((s) => s.role === 'system' || (s.role === 'message' && s.label === 'system'));
            expect(systemSeg?.chunks?.map((c) => c.label)).toEqual(['preamble', 'help', 'vars']);
            // 字节之和 = 正文（不是整条 message 包装的 JSON）
            expect(systemSeg!.chunks!.reduce((sum, c) => sum + c.bytes, 0)).toBe(Buffer.byteLength(system, 'utf8'));
        }
    });

    it('正文按原样读回（**不设单条上限**：大文本不截断）', async () => {
        const big = 'x'.repeat(3 * 1024 * 1024);
        recordRequest(home, {
            at: Date.now(),
            turnId: 't2',
            seq: 1,
            url: 'u',
            method: 'POST',
            body: bodyOf([{ role: 'tool', content: big }]),
        });
        await settle('t2', 1);

        const [entry] = await listSteps(home, 't2');
        const manifest = await readManifest(home, dayOf(entry!.at), entry!);
        expect(manifest).not.toBeNull();
        const toolSegment = manifest!.segments.find((s) => s.label === 'tool');
        expect(toolSegment?.bytes).toBeGreaterThan(3 * 1024 * 1024);
        const text = await readBlob(home, toolSegment!.sha);
        expect(text).toContain(big.slice(0, 100));
        expect(text).toHaveLength(toolSegment!.bytes);
    });
});

describe('S2 diff 比 hash', () => {
    it('第二步只多一条消息：diff 报 1 条新增、0 条修改', async () => {
        const history = [
            { role: 'user', content: '问题' },
            { role: 'assistant', content: '回答' },
        ];
        recordRequest(home, { at: Date.now(), turnId: 't3', seq: 1, url: 'u', method: 'POST', body: bodyOf(history) });
        recordRequest(home, {
            at: Date.now(),
            turnId: 't3',
            seq: 2,
            url: 'u',
            method: 'POST',
            body: bodyOf([...history, { role: 'tool', content: '读了文件' }]),
        });
        await settle('t3', 2);

        const steps = await listSteps(home, 't3');
        const first = await readManifest(home, dayOf(steps[0]!.at), steps[0]!);
        const second = await readManifest(home, dayOf(steps[1]!.at), steps[1]!);
        const diff = diffSegments(first!.segments, second!.segments);
        expect(diff.added).toHaveLength(1);
        expect(diff.changed).toHaveLength(0);
        expect(diff.removed).toHaveLength(0);
        expect(diff.added[0]?.label).toBe('tool');
    });

    it('同位置同角色内容变了 → 归到「改了」，不是删了又加', async () => {
        recordRequest(home, {
            at: Date.now(),
            turnId: 't4',
            seq: 1,
            url: 'u',
            method: 'POST',
            body: bodyOf([{ role: 'user', content: '第一版' }]),
        });
        recordRequest(home, {
            at: Date.now(),
            turnId: 't4',
            seq: 2,
            url: 'u',
            method: 'POST',
            body: bodyOf([{ role: 'user', content: '第二版' }]),
        });
        await settle('t4', 2);
        const steps = await listSteps(home, 't4');
        const first = await readManifest(home, dayOf(steps[0]!.at), steps[0]!);
        const second = await readManifest(home, dayOf(steps[1]!.at), steps[1]!);
        const diff = diffSegments(first!.segments, second!.segments);
        expect(diff.changed).toHaveLength(1);
        expect(diff.added).toHaveLength(0);
    });
});

describe('S3 体积纪律（5GB 上限 / 整天淘汰 / 今天不删）', () => {
    function makeDay(dir: string, day: string, size: number): void {
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, `${day}.jsonl.zst`), Buffer.alloc(size));
        writeFileSync(join(dir, `${day}.idx.jsonl`), '{}\n');
    }

    it('超预算时删最老的天、保留今天；旧格式目录一起淘汰', async () => {
        const now = new Date(2026, 11, 12, 12, 0, 0).getTime();
        const today = '2026-12-12';
        makeDay(requestsDirOf(home), '2026-12-09', 600);
        makeDay(requestsDirOf(home), '2026-12-10', 600);
        makeDay(requestsDirOf(home), today, 600);
        // 旧格式（`log/request`）也计入
        makeDay(join(home, 'log', 'request'), '2026-12-08', 600);
        // 今天自己 600 + 12-10 600 = 1200 > 1000 ⇒ 先删 12-08、再删 12-09
        const result = await sweepContent(home, {
            now,
            config: { maxBytes: 1_000, minDays: 1, blobKeepDays: 7 },
        });
        expect(result.removedDays).toContain('2026-12-08');
        expect(result.removedDays).not.toContain(today);
        expect(result.overBudget).toBe(false);
        // 今天还在
        expect(statSync(join(requestsDirOf(home), `${today}.jsonl.zst`)).size).toBe(600);
    });

    it('今天自己就超预算：只告警，不删今天', async () => {
        const now = new Date(2026, 11, 12, 12, 0, 0).getTime();
        makeDay(requestsDirOf(home), '2026-12-12', 5_000);
        const result = await sweepContent(home, { now, config: { maxBytes: 1_000, minDays: 1, blobKeepDays: 7 } });
        expect(result.removedDays).toEqual([]);
        expect(result.overBudget).toBe(true);
    });

    it('久没人碰的 blob 会被清掉，新的一点不动', async () => {
        recordRequest(home, {
            at: Date.now(),
            turnId: 't5',
            seq: 1,
            url: 'u',
            method: 'POST',
            body: bodyOf([{ role: 'user', content: '要留下的' }]),
        });
        await settle('t5', 1);
        const keep = blobFiles();
        expect(keep.length).toBeGreaterThan(0);

        // 造一个「十天前」的孤儿 blob
        const orphan = join(blobsDirOf(home), 'zz', 'deadbeef.zst');
        mkdirSync(dirname(orphan), { recursive: true });
        writeFileSync(orphan, 'x');
        const old = (Date.now() - 10 * 24 * 3600 * 1000) / 1000;
        utimesSync(orphan, old, old);

        const result = await sweepContent(home, {
            now: Date.now(),
            config: { maxBytes: 5 * 1024 ** 3, minDays: 1, blobKeepDays: 7 },
        });
        expect(result.removedBlobs).toBe(1);
        expect(blobFiles()).not.toContain(orphan);
        for (const path of keep) expect(blobFiles()).toContain(path);
    });

    it('sweep 结果 → 维护任务摘要（调度器与子进程共用同一份措辞）', () => {
        expect(
            summarizeContentSweep({ removedDays: [], removedBlobs: 0, bytes: 0, overBudget: false }),
        ).toEqual({
            summary: '无需淘汰（预算内、没有孤儿 blob）',
            stats: { removedDays: 0, removedBlobs: 0, bytes: 0 },
        });
        expect(
            summarizeContentSweep({ removedDays: ['2026-12-01'], removedBlobs: 2, bytes: 3 * 1024 * 1024, overBudget: false }),
        ).toEqual({
            summary: '淘汰 1 天 / 2 个 blob（3 MB）',
            stats: { removedDays: 1, removedBlobs: 2, bytes: 3 * 1024 * 1024 },
        });
        expect(
            summarizeContentSweep({ removedDays: [], removedBlobs: 0, bytes: 0, overBudget: true }).summary,
        ).toContain('仍超预算');
    });
});

describe('S4 配置', () => {
    it('缺省 5GB / 留今天；`content.json` 能覆盖', async () => {
        expect((await loadContentConfig(home)).maxBytes).toBe(5 * 1024 ** 3);
        writeFileSync(join(home, 'content.json'), JSON.stringify({ maxBytes: 1234, minDays: 2, blobKeepDays: 3 }));
        const config = await loadContentConfig(home);
        expect(config).toEqual({ maxBytes: 1234, minDays: 2, blobKeepDays: 3 });
    });

    it('坏配置当没写（不因为一个坏文件把观测搞挂）', async () => {
        writeFileSync(join(home, 'content.json'), 'not json');
        expect((await loadContentConfig(home)).maxBytes).toBe(5 * 1024 ** 3);
    });

    it('content 目录落在 <home>/content 下', () => {
        expect(contentDirOf('/tmp/x')).toBe('/tmp/x/content');
    });
});

/** 与 `dayKeyOf` 同口径（测试里自己算，避免把被测函数当基准） */
function dayOf(at: number): string {
    const d = new Date(at);
    const pad = (n: number): string => String(n).padStart(2, '0');
    return `${String(d.getFullYear())}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
