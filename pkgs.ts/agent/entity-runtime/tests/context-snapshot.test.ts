// context-snapshot.test.ts —— 会话级 system 快照的**重启恢复**与**不可控 tools 变更**。
//
// 口径（2026-12-18 用户）：
//   · 保存到会话历史的消息是下次发送的基础；变量变化（含 help 等 system 内容之外的）只能走 user 增量；
//   · 重启后同段逐字沿用上次的 system + 变量树 cursor，离开期间的变化以 user `vars:` 增量补；
//   · tools 定义是 AI SDK 自己拼进请求前缀的不可控内容：变了必须识别并自动压缩换段（重建 system）。

import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { MockLanguageModelV3 } from 'ai/test';
import { load } from 'js-yaml';
import { describe, expect, it } from 'vitest';

import { BOT_A, HUMAN, makeChat, waitFor } from './support/harness';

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

function sysOf(messages: Array<{ role: string; content: unknown }>): string {
    return messages
        .filter((m) => m.role === 'system')
        .map((m) => textOf(m.content))
        .join('\n');
}

describe('会话级 system 快照：重启恢复 + tools 不可控变更', () => {
    it('重启后 system 逐字不变；离开期间改的 variables 走 user 增量', async () => {
        const cwd = mkdtempSync(join(tmpdir(), 'ctx-snapshot-'));
        writeFileSync(join(cwd, 'AGENTS.md'), '规则：改代码先开 worktree。\n');
        const h = makeChat({ realAgent: true, cwd, mockReply: '好' });

        await h.chat.say({ text: '@diy 第一句', author: HUMAN });
        await waitFor(() => h.modelCalls.length >= 1, 5000);
        await waitFor(() => !h.chat.busy(), 5000);
        const firstSystem = sysOf(promptMessages(h.modelCalls[0]!));

        const persisted = h.store.sessionJournal(BOT_A.id).loadContextState?.();
        expect(persisted?.system).toContain('vars:');
        expect(persisted?.snapshot.tree).toBeDefined();
        expect(persisted?.toolsHash).toBeDefined();

        // 重启期间发生变量变化（任务日志追加一条）—— 不是 tools（受控内容）
        h.store.appendJournal(h.spec.id, { kind: 'decision', text: '重启期间的新决定' });

        const restarted = makeChat({ realAgent: true, cwd, mockReply: '好', store: h.store, spec: h.spec });
        await restarted.chat.say({ text: '@diy 第二句', author: HUMAN });
        await waitFor(() => restarted.modelCalls.length >= 1, 5000);

        const prompt = promptMessages(restarted.modelCalls[0]!);
        // ① system 逐字沿用上次发出的那份（前缀缓存不破）
        expect(sysOf(prompt)).toBe(firstSystem);
        // ② 离开期间的变化以 user 增量补出
        const deltas = prompt
            .filter((m) => m.role === 'user')
            .map((m) => textOf(m.content))
            .filter((text) => text.startsWith('vars:'))
            .map((text) => load(text) as { vars?: Record<string, unknown> });
        expect(JSON.stringify(deltas)).toContain('重启期间的新决定');
    });

    it('tools 指纹变了（不可控前缀）→ 自动压缩换段，新 system 收进当前变量', async () => {
        const cwd = mkdtempSync(join(tmpdir(), 'ctx-snapshot-tools-'));
        writeFileSync(join(cwd, 'AGENTS.md'), '规则：改代码先开 worktree。\n');
        const h = makeChat({ realAgent: true, cwd, mockReply: '好' });

        await h.chat.say({ text: '@diy 第一句', author: HUMAN });
        await waitFor(() => h.modelCalls.length >= 1, 5000);
        await waitFor(() => !h.chat.busy(), 5000);
        const firstSystem = sysOf(promptMessages(h.modelCalls[0]!));

        // 伪造「上次记录的工具指纹和当前不同」（等价于代码部署后 tools 定义被改）
        const journal = h.store.sessionJournal(BOT_A.id);
        const persisted = journal.loadContextState?.();
        expect(persisted).toBeDefined();
        journal.saveContextState?.({ ...persisted!, toolsHash: 'stale-tools-hash' });

        h.store.appendJournal(h.spec.id, { kind: 'decision', text: '工具变更后的新决定' });
        const restarted = makeChat({ realAgent: true, cwd, mockReply: '好', store: h.store, spec: h.spec });
        await restarted.chat.say({ text: '@diy 第二句', author: HUMAN });
        await waitFor(() => restarted.modelCalls.length >= 1, 5000);

        const prompt = promptMessages(restarted.modelCalls[0]!);
        const newSystem = sysOf(prompt);
        // 换段 → system 重建（收进当前变量）；而不是沿用旧 system
        expect(newSystem).not.toBe(firstSystem);
        expect(newSystem).toContain('工具变更后的新决定');
        // 自动压缩落下的折叠说明进了历史（旧历史被压缩找回）
        expect(JSON.stringify(prompt)).toContain('已折叠');
    });
});
