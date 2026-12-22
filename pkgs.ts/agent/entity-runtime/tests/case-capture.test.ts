// case-capture.test.ts —— 出事那一轮留档（只留失败、只留开头一截、有上限、永不抛）。

import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { captureCase, casePath, pruneCases } from '@diy-agent/agent/case-capture';

const dirs: string[] = [];
function home(): string {
    const dir = mkdtempSync(join(tmpdir(), 'case-cap-'));
    dirs.push(dir);
    return dir;
}
afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const FACTS = {
    code: 'gateway/429',
    origin: 'gateway' as const,
    retryable: true,
    httpStatus: 429,
    raw: { type: 'AI_APICallError', message: 'overloaded' },
};

describe('captureCase', () => {
    it('落到 <home>/cases/<code>/<turnId>.json，带四时刻与响应帧开头', async () => {
        const root = home();
        const path = captureCase(root, {
            at: 1_700_000_000_000,
            turnId: 'turn-1',
            modelKey: 'acc@prov/model',
            facts: FACTS,
            timing: {
                at: 1_700_000_000_000,
                headersMs: 6_800,
                firstChunkMs: 6_805,
                totalMs: 9_000,
                bytes: 3_130,
                outcome: 'ok',
                status: 200,
                url: 'gw.test/v1/chat/completions',
                head: 'data: {"a":1}\n\n',
            },
            producedChars: 42,
        });
        expect(path).toBe(casePath(root, 'gateway/429', 'turn-1'));
        const saved = JSON.parse(readFileSync(path!, 'utf8')) as Record<string, unknown>;
        expect(saved['code']).toBe('gateway/429');
        expect(saved['modelKey']).toBe('acc@prov/model');
        expect(saved['producedChars']).toBe(42);
        const timing = saved['timing'] as Record<string, unknown>;
        expect(timing['headersMs']).toBe(6_800);
        // 响应帧开头：回放「吐了什么、断在哪」就靠它
        expect(timing['head']).toContain('data:');
    });

    it('没有数据根 / 写失败：返回 undefined，不抛', async () => {
        expect(captureCase(undefined, { at: 1, turnId: 't', modelKey: 'm', facts: FACTS })).toBeUndefined();
    });

    it('超量淘汰：只留最近 N 份', async () => {
        const root = home();
        const dir = join(root, 'cases', 'x');
        mkdirSync(dir, { recursive: true });
        for (let i = 0; i < 12; i += 1) {
            const path = join(dir, `t${String(i)}.json`);
            writeFileSync(path, '{}', 'utf8');
            // 老 → 新：i 越小越旧
            utimesSync(path, new Date(1_700_000_000_000 + i * 1000), new Date(1_700_000_000_000 + i * 1000));
        }
        expect(pruneCases(root, 10)).toBe(2);
        const left = readdirSync(dir).sort();
        // 最旧的 t0 / t1 被删
        expect(left).not.toContain('t0.json');
        expect(left).not.toContain('t1.json');
        expect(left).toHaveLength(10);
    });
});
