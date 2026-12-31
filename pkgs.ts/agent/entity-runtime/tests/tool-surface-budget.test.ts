// tool-surface-budget.test.ts —— 工具面**字节预算**（Work #327 工具治理，2026-12-31）。
//
// 为什么钉这个：tools 段每轮随 system 常驻（且排在 system 之前，改一个字节就作废前缀缓存）；
// #327 之前 31 个工具 / 43.5K（不含提醒），用户口径「schema 太大、低频工具精简」。
// 治理后：22 个工具 / ~24.8K（含 C 档提醒）。这里把「不许再悄悄长回去」变成机器判据：
//   · 工具数 ≤ 23（新增工具要么替代一个旧的，要么说明理由并改这里的预算）；
//   · 全量 tools JSON ≤ 26KB；
//   · 单个工具描述 ≤ 1400 字符（含宿主注入的提醒）；
//   · 任一参数描述 ≤ 60 字符。
// 工具描述**不是**文档：细则归 docs/tool-governance.md 与 .diy/knowledge/。
import { describe, expect, it } from 'vitest';

import { canonicalToolsOf } from '../../agent/src/turn-engine';
import { buildChatTools } from '../../chat-tools/src/index';
import { buildWorkTools } from '../../work-tools/src/index';
import { toolReminder } from '../src/workItems-remind';

function buildSurface() {
    const anyHost: any = new Proxy(
        {},
        {
            get: (_t, p) => {
                if (p === 'workerScope') return false;
                if (p === 'toolReminder') return toolReminder({ prompt: true, envelope: true, tool: true });
                if (p === 'timeoutMs') return 30_000;
                if (p === 'api') return {};
                if (p === 'list') return () => [];
                if (p === 'names') return () => [];
                if (p === 'mounted') return () => [];
                if (p === 'registry') return { list: () => [], listPersisted: async () => [] };
                return () => undefined;
            },
        },
    );
    const chat = buildChatTools({
        cwd: '/tmp',
        shell: true,
        bashTimeoutMs: 300_000,
        ask: anyHost,
        jobs: anyHost,
        code: anyHost,
        readImage: anyHost,
        postMessage: anyHost,
        compress: anyHost,
        skills: anyHost,
        mounts: anyHost,
    } as any);
    const work = buildWorkTools({
        onJournal: () => {},
        journalKinds: ['decision', 'pitfall', 'review', 'progress', 'learn'] as any,
        workItems: anyHost,
        artifacts: anyHost,
        artifactKinds: ['service', 'doc', 'evidence', 'image', 'report', 'link'] as any,
        workers: anyHost,
    } as any);
    return canonicalToolsOf({ ...chat, ...work } as any)!;
}

function walkDescriptions(node: unknown, path: string, out: Array<{ path: string; length: number }>): void {
    if (node === null || typeof node !== 'object') return;
    const record = node as Record<string, unknown>;
    if (typeof record['description'] === 'string') out.push({ path, length: record['description'].length });
    for (const [key, value] of Object.entries(record)) {
        if (key === 'description') continue;
        walkDescriptions(value, `${path}.${key}`, out);
    }
}

describe('工具面预算（#327 工具治理）', () => {
    const tools = buildSurface() as Record<string, { description?: string; inputSchema?: { toJSONSchema?: () => unknown } }>;

    it('低频工具已转 RPC：没有 work_step_* / flow_move / workitem_move', () => {
        const names = Object.keys(tools);
        expect(names.filter((name) => name.startsWith('work_step_'))).toEqual([]);
        expect(names).not.toContain('flow_move');
        expect(names).not.toContain('workitem_move');
    });

    it('工具数 ≤ 23、全量 tools JSON ≤ 26KB', () => {
        let total = 0;
        for (const [name, item] of Object.entries(tools)) {
            const parameters = item.inputSchema?.toJSONSchema?.();
            const json = JSON.stringify({ name, description: item.description ?? '', ...(parameters === undefined ? {} : { parameters }) });
            total += Buffer.byteLength(json);
        }
        expect(Object.keys(tools).length).toBeLessThanOrEqual(23);
        expect(total).toBeLessThanOrEqual(26_000);
    });

    it('单个工具描述 ≤ 1400 字符；任一参数描述 ≤ 60 字符', () => {
        for (const [name, item] of Object.entries(tools)) {
            expect((item.description ?? '').length, `${name} 描述过长`).toBeLessThanOrEqual(1400);
            const schema = item.inputSchema?.toJSONSchema?.();
            const params: Array<{ path: string; length: number }> = [];
            walkDescriptions(schema, name, params);
            for (const param of params) expect(param.length, `${param.path} 参数描述过长`).toBeLessThanOrEqual(60);
        }
    });
});
