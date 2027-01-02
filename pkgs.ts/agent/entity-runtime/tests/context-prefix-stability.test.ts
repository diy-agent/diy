// context-prefix-stability.test.ts —— BotRuntime 集成级：上下文前缀稳定性（缓存命中契约）。
//
// 用户口径（2026-12-18）：
//   · 保存到会话历史的消息就是下次发送的基础；
//   · 新一步算出的变量 / system 内容变更只能以 user 增量注入；请求前缀永远不变；
//   · 重启后仍逐字沿用旧前缀（system 快照 + 历史消息 + cursor）；
//   · 只有换段（压缩 / help 段变 / tools 不可控变更）才允许重建 system / 重写历史，换段后再次保持前缀稳定。
//
// 断言口径 = mock 模型实际收到的 prompt（`doStreamCalls[i].prompt`），逐条比较序列化字节。
//
// ⚠️ **严肃性（缓存算法契约测试，不许随手改断言）**：
//   · 这套前缀不变式 = 生产计费红线（命中/未命中实测 ≈18× 价差，见 `.diy/knowledge/dev/context.md#cache-economics`）；
//   · 改缓存 / 压缩 / 信封相关的任何代码，必须跑本文件 + `context-snapshot.test.ts` + `context/tests/{snapshot,session}.test.ts`；
//   · 如果WorkItem真的要求换段（重建 system / 重写历史），在测试里显式断「新基线」并在 PR 里写明理由；
//   · **禁止**为了让绿而删除/弱化「逐条字节前缀」「只追加 N 条」这类断言（包一层 exists 也不行）。

import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { MockLanguageModelV3 } from 'ai/test';
import { describe, expect, it } from 'vitest';

import type { Chat } from '@diy-agent/agent';
import { BOT_A, HUMAN, makeChat, waitFor } from './support/harness';
import { clearWatchCache } from '../src/watch-cache';

function promptOf(call: MockLanguageModelV3, index = 0): unknown[] {
    return call.doStreamCalls[index]!.prompt as unknown[];
}

function bytesOf(value: unknown): string {
    return JSON.stringify(value);
}

function expectAppendOnly(prev: readonly unknown[], next: readonly unknown[]): void {
    expect(next.length).toBeGreaterThan(prev.length);
    expect(next.slice(0, prev.length).map(bytesOf)).toEqual(prev.map(bytesOf));
}

function textOfContent(content: unknown): string {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    return (content as Array<{ type?: string; text?: string }>)
        .filter((part) => part.type === 'text' && typeof part.text === 'string')
        .map((part) => part.text as string)
        .join('');
}

function deltaTextsOf(prompt: readonly unknown[]): string[] {
    return prompt
        .map((message) => {
            if (typeof message !== 'object' || message === null) return '';
            const record = message as { role?: unknown; content?: unknown };
            return record.role === 'user' ? textOfContent(record.content) : '';
        })
        .filter((text) => {
            try {
                const v = JSON.parse(text) as Record<string, unknown>;
                // 增量信封可能是 vars / updates 两段之一（u36 起 updates 是正式路径）
                return v !== null && typeof v === 'object' && ('vars' in v || 'updates' in v);
            } catch {
                return false;
            }
        });
}

function systemOf(prompt: readonly unknown[]): string {
    const sys = prompt.find(
        (message) => typeof message === 'object' && message !== null && (message as { role?: unknown }).role === 'system',
    );
    return sys === undefined ? '' : textOfContent((sys as { content?: unknown }).content);
}

describe('BotRuntime 集成：请求前缀只追加（system 不变 + 只有 vars 增量）', () => {
    it('多轮变量变更 / 重启 / 压缩：实际请求前缀稳定，只有新 vars 增量注入', async () => {
        const cwd = mkdtempSync(join(tmpdir(), 'ctx-prefix-'));
        writeFileSync(join(cwd, 'AGENTS.md'), '规则 v1\n');
        const spec: Chat = {
            id: 'chat:1',
            type: 'task',
            botId: BOT_A.id,
            data: {
                title: '稳定性任务',
                module: '模块一',
                status: 'open',
                dir: cwd,
                created: '2026-12-18',
                updated: '',
            },
        };
        const options = { realAgent: true, cwd, mockReply: '好', spec } as const;
        const h = await makeChat(options);

        // ── 第 1 轮：建立基线 ───────────────────────────────────────────
        await h.chat.say({ text: '@diy 第一句', author: HUMAN });
        await waitFor(async () => h.modelCalls.length >= 1, 5000);
        await waitFor(async () => !h.chat.busy(), 5000);
        const p1 = promptOf(h.modelCalls[0]!);
        const sys1 = systemOf(p1);
        expect(sys1).toContain('模块一');

        // 各种受控内容变化：任务模块 / 状态 / 更新时间 + AGENTS.md + journal
        h.spec.data['module'] = '模块二';
        writeFileSync(join(cwd, 'AGENTS.md'), '规则 v2\n');
        clearWatchCache();
        h.spec.data['status'] = 'closed';
        h.spec.data['updated'] = '2026-12-18';
        h.store.appendJournal(h.spec.id, { kind: 'decision', text: '决定甲' });

        // ── 第 2 轮：同一进程内变量变了 ────────────────────────────────
        await h.chat.say({ text: '@diy 第二句', author: HUMAN });
        await waitFor(async () => h.modelCalls.length >= 2, 5000);
        await waitFor(async () => !h.chat.busy(), 5000);
        const p2 = promptOf(h.modelCalls[1]!);
        expectAppendOnly(p1, p2);
        expect(systemOf(p2)).toBe(sys1);
        // 追加的只有：上轮 assistant + 新用户话 + 一条 vars 增量（不重发历史、不动 system）
        expect(p2.slice(p1.length)).toHaveLength(3);
        expect(deltaTextsOf(p2).length - deltaTextsOf(p1).length).toBe(1);
        // 尾部只有一条新的 vars 增量，且只含变化值（不是全量重发）
        const delta2 = deltaTextsOf(p2).at(-1)!;
        const parsed2 = JSON.parse(delta2) as { vars?: Record<string, unknown> };
        expect(delta2).toContain('模块二');
        expect(delta2).toContain('closed');
        expect(delta2).toContain('决定甲');
        expect(delta2).toContain('规则 v2');
        expect(JSON.stringify(parsed2)).not.toContain('模块一');

        // ── 重启：离开期间继续改变量 → 前缀仍是 p2 的纯扩展 ──────────
        h.spec.data['module'] = '模块三';
        writeFileSync(join(cwd, 'AGENTS.md'), '规则 v3\n');
        clearWatchCache();
        h.store.appendJournal(h.spec.id, { kind: 'pitfall', text: '决定乙' });

        const restarted = await makeChat({ ...options, store: h.store, spec: h.spec });
        await restarted.chat.say({ text: '@diy 第三句', author: HUMAN });
        await waitFor(async () => restarted.modelCalls.length >= 1, 5000);
        await waitFor(async () => !restarted.chat.busy(), 5000);
        const p3 = promptOf(restarted.modelCalls[0]!);
        expectAppendOnly(p2, p3);
        expect(systemOf(p3)).toBe(sys1);
        expect(p3.slice(p2.length)).toHaveLength(3);
        expect(deltaTextsOf(p3).length - deltaTextsOf(p2).length).toBe(1);
        const delta3 = deltaTextsOf(p3).at(-1)!;
        expect(delta3).toContain('模块三');
        expect(delta3).toContain('决定乙');
        expect(delta3).toContain('规则 v3');

        // ── 压缩换段：允许重建 system / 重写历史 ──────────────────────
        const compacted = await restarted.chat.forceCompactFor(BOT_A.id, { keepTurns: 0, strategy: 'recall' });
        expect(compacted?.dropped).toBeGreaterThan(0);

        await restarted.chat.say({ text: '@diy 第四句', author: HUMAN });
        await waitFor(async () => restarted.modelCalls.length >= 2, 5000);
        await waitFor(async () => !restarted.chat.busy(), 5000);
        const p4 = promptOf(restarted.modelCalls[1]!);
        const sys4 = systemOf(p4);
        expect(sys4).not.toBe(sys1);
        // 新段 system 收进当前全量变量
        expect(sys4).toContain('模块三');
        expect(sys4).toContain('决定乙');
        expect(sys4).toContain('规则 v3');
        expect(JSON.stringify(p4)).toContain('已折叠');

        // ── 压缩之后：新的前缀再次稳定（只追加）───────────────────────
        restarted.spec.data['module'] = '模块四';
        restarted.store.appendJournal(restarted.spec.id, { kind: 'progress', text: '决定丙' });
        await restarted.chat.say({ text: '@diy 第五句', author: HUMAN });
        await waitFor(async () => restarted.modelCalls.length >= 3, 5000);
        await waitFor(async () => !restarted.chat.busy(), 5000);
        const p5 = promptOf(restarted.modelCalls[2]!);
        expectAppendOnly(p4, p5);
        expect(systemOf(p5)).toBe(sys4);
        expect(p5.slice(p4.length)).toHaveLength(3);
        expect(deltaTextsOf(p5).length - deltaTextsOf(p4).length).toBe(1);
        const delta5 = deltaTextsOf(p5).at(-1)!;
        expect(delta5).toContain('模块四');
        expect(delta5).toContain('决定丙');
    });
});
