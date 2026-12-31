// self-in-vars.test.ts —— 自量（`vars.self`）进模型**真收到的请求**（不是只看 ContextSession 单测）。
//
// 判据两条，都来自用户的硬约束（2026-12-09）：
//   ① `vars` 怎么变都**不许**改 system（前缀缓存不能破）；
//   ② 变化只以 user 增量出现，且**不注入空增量**。
//
// 为什么必须走真 runAgent + mock 模型：`self` 的取数在 `TurnEngine`，而「谁来取、什么时候取」
// 是房间层接的线（`bot-runtime.ts::contextSessionOf` 的 `self: () => engineOf(bot.id)?.selfValue()`）。
// 只测 `buildSelfValue` 测不到接线。

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { MockLanguageModelV3 } from 'ai/test';
import { describe, expect, it } from 'vitest';

import { HUMAN, makeChat, waitFor } from './support/harness';

function promptMessages(call: MockLanguageModelV3): Array<{ role: string; content: unknown }> {
    return call.doStreamCalls[0]!.prompt as Array<{ role: string; content: unknown }>;
}

function textOf(content: unknown): string {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    return (content as Array<{ type?: string; text?: string }>)
        .filter((part) => part.type === 'text' && typeof part.text === 'string')
        .map((part) => part.text as string)
        .join('');
}

describe('self 进 vars：只走 user 增量，system 不动', () => {
    it('第二轮的真请求里出现 `vars: self`，而 system 段与第一轮逐字相同', async () => {
        const cwd = mkdtempSync(join(tmpdir(), 'self-vars-'));
        // windowTokens 给出窗口上限（否则 window 缺席，只剩 last.cacheHit；见 self-value）
        const h = await makeChat({ realAgent: true, cwd, mockReply: '好', windowTokens: 200000 });

        // 第一轮：跑完一步之后 session 才有用量
        await h.chat.say({ text: '@diy 第一句', author: HUMAN });
        await waitFor(async () => h.modelCalls.length >= 1, 5000);
        await waitFor(async () => !h.chat.busy(), 5000);

        // 第二轮：这一步的增量里应当带上 self
        await h.chat.say({ text: '@diy 第二句', author: HUMAN });
        await waitFor(async () => h.modelCalls.length >= 2, 5000);

        const first = promptMessages(h.modelCalls[0]!);
        const second = promptMessages(h.modelCalls.at(-1)!);

        // ① system 逐字不变（前缀缓存的前提）
        const sysOf = (messages: Array<{ role: string; content: unknown }>): string =>
            messages.filter((m) => m.role === 'system').map((m) => textOf(m.content)).join('\n');
        expect(sysOf(second)).toBe(sysOf(first));
        // 开段时 self 缺席 ⇒ 它绝不冻在 system 快照里
        expect(JSON.stringify((JSON.parse(sysOf(second)) as { vars?: Record<string, unknown> }).vars ?? {})).not.toContain('"self"');

        // ② 第二轮确实来了一条 `updates: self` 的 user 增量
        const deltas = second
            .filter((m) => m.role === 'user')
            .map((m) => textOf(m.content))
            .filter((text) => {
                try {
                    const v = JSON.parse(text) as Record<string, unknown>;
                    return v !== null && typeof v === 'object' && 'updates' in v;
                } catch {
                    return false;
                }
            })
            .map((text) => JSON.parse(text) as { updates?: Record<string, unknown> });
        const withSelf = deltas.filter((parsed) => parsed.updates?.['self'] !== undefined);
        expect(withSelf.length).toBeGreaterThan(0);

        const selfUpdate = withSelf[0]!.updates!['self'] as { changes?: Array<{ path: unknown[]; set?: unknown }> };
        // 首次出现是整节点 set（path ['vars']）；后续步是叶子 path（['vars','window','ratio'] …）
        const firstSet = selfUpdate.changes?.[0]?.set as
            | { window?: { ratio?: number }; last?: { cacheHit?: number }; turn?: unknown }
            | undefined;
        // 窗口占比是真数（mock 的 usage：input 10 / output 5；窗口上限 200000 ⇒ ratio 有值，虽很小）
        expect(typeof firstSet === 'object' && firstSet !== null).toBe(true);
        expect(typeof firstSet?.window?.ratio).toBe('number');
        // Work #328 u1：只留能改变决定的数 —— 遥测字段（last.output / last.cost / turn.steps / window.used）不再进上下文
        expect(JSON.stringify(firstSet)).not.toContain('"output"');
        expect(JSON.stringify(firstSet)).not.toContain('"used"');
        expect(JSON.stringify(firstSet)).not.toContain('"steps"');
        // 第一轮已经收尾 ⇒ 第二轮首步时本轮无花费（0 步）→ turn 缺席（不编 0）
        expect(firstSet?.turn).toBeUndefined();
    });
});
