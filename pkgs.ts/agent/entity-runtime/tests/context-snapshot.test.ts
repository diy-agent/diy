// context-snapshot.test.ts —— 会话级 system 快照的**重启恢复**与**不可控 tools 变更**。
//
// 口径（2026-12-18 用户）：
//   · 保存到会话历史的消息是下次发送的基础；变量变化（含 help 等 system 内容之外的）只能走 user 增量；
//   · 重启后同段逐字沿用上次的 system + 变量树 cursor，离开期间的变化以 user `vars:` 增量补；
//   · tools 定义是 AI SDK 自己拼进请求前缀的不可控内容：变了必须识别并自动压缩换段（重建 system）。
//
// ⚠️ **严肃性**：这里守的是**缓存前缀持久化契约**（落盘 system 快照 + cursor + tools 指纹；
// 重启逐字复用；不可控换段强制 0 轮 + 八维自查）。改判据 = 改计费（命中/未命中 ≈18× 价差），
// 改前先读 `pkgs.ts/agent/context/src/session.ts` 头与 `context-prefix-stability.test.ts`。

import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { MockLanguageModelV3 } from 'ai/test';
import { describe, expect, it } from 'vitest';

import { BOT_A, buildHarnessTools, HUMAN, makeChat, waitFor } from './support/harness';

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
        const h = await makeChat({ realAgent: true, cwd, mockReply: '好' });

        await h.chat.say({ text: '@diy 第一句', author: HUMAN });
        await waitFor(async () => h.modelCalls.length >= 1, 5000);
        await waitFor(async () => !h.chat.busy(), 5000);
        const firstSystem = sysOf(promptMessages(h.modelCalls[0]!));

        const persisted = h.store.sessionJournal(BOT_A.id).loadContextState?.();
        expect(persisted?.system).toContain('"vars":');
        expect(persisted?.snapshot.tree).toBeDefined();
        expect(persisted?.toolsHash).toBeDefined();

        // 重启期间发生变量变化（任务日志追加一条）—— 不是 tools（受控内容）
        h.store.appendJournal(h.spec.id, { kind: 'decision', text: '重启期间的新决定' });

        const restarted = await makeChat({ realAgent: true, cwd, mockReply: '好', store: h.store, spec: h.spec });
        await restarted.chat.say({ text: '@diy 第二句', author: HUMAN });
        await waitFor(async () => restarted.modelCalls.length >= 1, 5000);

        const prompt = promptMessages(restarted.modelCalls[0]!);
        // ① system 逐字沿用上次发出的那份（前缀缓存不破）
        expect(sysOf(prompt)).toBe(firstSystem);
        // ② 离开期间的变化以 user 增量补出
        const deltas = prompt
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
        expect(JSON.stringify(deltas)).toContain('重启期间的新决定');
    });

    it('tools 指纹变了（不可控前缀）→ 自动压缩换段，新 system 收进当前变量', async () => {
        const cwd = mkdtempSync(join(tmpdir(), 'ctx-snapshot-tools-'));
        writeFileSync(join(cwd, 'AGENTS.md'), '规则：改代码先开 worktree。\n');
        const h = await makeChat({ realAgent: true, cwd, mockReply: '好' });

        await h.chat.say({ text: '@diy 第一句', author: HUMAN });
        await waitFor(async () => h.modelCalls.length >= 1, 5000);
        await waitFor(async () => !h.chat.busy(), 5000);
        const firstSystem = sysOf(promptMessages(h.modelCalls[0]!));

        // 伪造「上次记录的工具指纹和当前不同」（等价于代码部署后 tools 定义被改）
        const journal = h.store.sessionJournal(BOT_A.id);
        const persisted = journal.loadContextState?.();
        expect(persisted).toBeDefined();
        journal.saveContextState?.({ ...persisted!, toolsHash: 'stale-tools-hash' });

        h.store.appendJournal(h.spec.id, { kind: 'decision', text: '工具变更后的新决定' });
        const restarted = await makeChat({ realAgent: true, cwd, mockReply: '好', store: h.store, spec: h.spec });
        await restarted.chat.say({ text: '@diy 第二句', author: HUMAN });
        await waitFor(async () => restarted.modelCalls.length >= 1, 5000);

        const prompt = promptMessages(restarted.modelCalls[0]!);
        const newSystem = sysOf(prompt);
        const packed = JSON.stringify(prompt);
        // 换段 → system 重建（收进当前变量）；而不是沿用旧 system
        expect(newSystem).not.toBe(firstSystem);
        expect(newSystem).toContain('工具变更后的新决定');
        // 自动压缩落下的折叠说明进了历史（旧历史被压缩找回）
        expect(packed).toContain('已折叠');
        // 不可控前缀换段 ⇒ 强制保留 0 轮：旧轮全部折叠，不再随请求发（u33：只剩自查指令里的最近上下文快照）
        const digestOne = (JSON.stringify(prompt) as string).includes('【系统预取的最近上下文】');
        expect(digestOne).toBe(true);
        expect(packed).toContain('最后一条用户消息：@diy 第一句');
        expect(
            prompt
                .filter((m) => m.role !== 'system')
                .map((m) => textOf(m.content))
                .filter((text) => !text.includes('【系统预取的最近上下文】'))
                .join('\n'),
        ).not.toContain('第一句');
        // 同一轮的请求带「找回记忆」自查指令（八维清单）——与手动压缩同一份文案
        expect(packed).toContain('压缩已完成');
        expect(packed).toContain('- 目标');
        expect(packed).toContain('系统自动压了一次');
        // 自查指令随历史保留进 transcript（2026-12-19 修：以前只进当轮请求 → 下一轮少一条 →
        // 前缀断、无 reset 记录 → 成本归因误判 self）
        await waitFor(async () => !restarted.chat.busy(), 5000);
        const loaded = h.store.sessionJournal(BOT_A.id).load();
        expect(JSON.stringify(loaded?.entries)).toContain('压缩已完成');
    });

    it('配置 keepTurns=2 时，tools 指纹变换段仍强制 0 轮（不留最近 2 轮）+ 带自查指令', async () => {
        const cwd = mkdtempSync(join(tmpdir(), 'ctx-snapshot-tools-keep-'));
        writeFileSync(join(cwd, 'AGENTS.md'), '规则：改代码先开 worktree。\n');
        const budget = { keepTurns: 2 };
        const h = await makeChat({ realAgent: true, cwd, mockReply: '好', budget });

        // 两轮历史（若按配置 keepTurns=2 会全部留下 —— 真正验证「强制 0 轮」）
        await h.chat.say({ text: '@diy 第一句', author: HUMAN });
        await waitFor(async () => h.modelCalls.length >= 1, 5000);
        await waitFor(async () => !h.chat.busy(), 5000);
        const firstSystem = sysOf(promptMessages(h.modelCalls[0]!));
        await h.chat.say({ text: '@diy 第二句', author: HUMAN });
        await waitFor(async () => h.modelCalls.length >= 2, 5000);
        await waitFor(async () => !h.chat.busy(), 5000);

        // 伪造「上次记录的工具指纹和当前不同」
        const journal = h.store.sessionJournal(BOT_A.id);
        const persisted = journal.loadContextState?.();
        expect(persisted).toBeDefined();
        journal.saveContextState?.({ ...persisted!, toolsHash: 'stale-tools-hash' });
        h.store.appendJournal(h.spec.id, { kind: 'decision', text: '工具变更后的新决定' });

        const restarted = await makeChat({ realAgent: true, cwd, mockReply: '好', store: h.store, spec: h.spec, budget });
        await restarted.chat.say({ text: '@diy 第三句', author: HUMAN });
        await waitFor(async () => restarted.modelCalls.length >= 1, 5000);

        const prompt = promptMessages(restarted.modelCalls[0]!);
        const packed = JSON.stringify(prompt);
        // 换段 + 新 system
        expect(sysOf(prompt)).not.toBe(firstSystem);
        expect(sysOf(prompt)).toContain('工具变更后的新决定');
        // 强制 0 轮：最近两轮的旧消息一条不留（无视配置的 keepTurns=2）；u33 快照里只留最后一条用户消息
        expect(packed).toContain('最后一条用户消息：@diy 第二句');
        const outsideDigest = prompt
            .filter((m) => m.role !== 'system')
            .map((m) => textOf(m.content))
            .filter((text) => !text.includes('【系统预取的最近上下文】'))
            .join('\n');
        expect(outsideDigest).not.toContain('第一句');
        expect(outsideDigest).not.toContain('第二句');
        expect(packed).toContain('已折叠');
        // 本轮用户消息仍在
        expect(packed).toContain('第三句');
        // 自查指令（按 0 轮口径）挂在本次请求上
        expect(packed).toContain('压缩已完成');
        expect(packed).toContain('系统自动压了一次');
        // 会话账里的这次压缩也是 0 轮 + 不摘要
        await waitFor(async () => !restarted.chat.busy(), 5000);
        const last = restarted.chat.sessionInfo()?.compactions.at(-1);
        expect(last?.budget.keepTurns).toBe(0);
        expect(last?.summarized).toBe(false);
    });

    it('外部工具（如 MCP）晚就绪：等它就绪后才定工具快照，之后不误报 tools-changed', async () => {
        const cwd = mkdtempSync(join(tmpdir(), 'ctx-snapshot-tools-ready-'));
        writeFileSync(join(cwd, 'AGENTS.md'), '规则：改代码先开 worktree。\n');
        let lateReady = false;
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        const lateTool = { description: 'late mcp tool', execute: async () => 'ok' } as ToolSet[string];
        let made = false;
        const pending = makeChat({
            realAgent: true,
            cwd,
            mockReply: '好',
            waitForToolsReady: () => gate,
            buildTools: (opts) => ({
                ...buildHarnessTools(opts),
                ...(lateReady ? { mcp__late__echo: lateTool } : {}),
            }),
        }).then((h) => {
            made = true;
            return h;
        });

        // 工具还没就绪 → 房间装配不该先拿「缺 MCP」的工具集定指纹
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(made).toBe(false);
        lateReady = true;
        release();
        const h = await pending;
        expect(made).toBe(true);

        await h.chat.say({ text: '@diy 第一句', author: HUMAN });
        await waitFor(async () => h.modelCalls.length >= 1, 5000);
        await waitFor(async () => !h.chat.busy(), 5000);
        const persisted = h.store.sessionJournal(BOT_A.id).loadContextState?.();
        expect(Object.keys(persisted?.toolsDigest ?? {})).toContain('mcp__late__echo');
        const firstSystem = sysOf(promptMessages(h.modelCalls[0]!));

        await h.chat.say({ text: '@diy 第二句', author: HUMAN });
        await waitFor(async () => h.modelCalls.length >= 2, 5000);
        await waitFor(async () => !h.chat.busy(), 5000);
        expect(sysOf(promptMessages(h.modelCalls[1]!))).toBe(firstSystem);
        const resets = h.store.sessionJournal(BOT_A.id).loadContextState?.()?.resets ?? [];
        expect(JSON.stringify(resets)).not.toContain('tools-changed');
    });
});
