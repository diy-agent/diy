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
        const h = await makeChat({ realAgent: true, cwd, mockReply: '好' });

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
        const self = selfUpdate.changes?.[0]?.set as { last?: { output?: number }; turn?: unknown } | undefined;
        // 上一步的输出 token 是真数（mock 每步 output=5，见 harness 的 mockUsage）
        expect(self?.last?.output).toBeGreaterThan(0);
        // 第一轮已经收尾 ⇒ 第二轮首步时本轮步数是 0，所以 turn 缺席（不编 0）
        expect(self?.turn).toBeUndefined();
    });
});
