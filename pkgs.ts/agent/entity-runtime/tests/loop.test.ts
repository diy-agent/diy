// loop.test.ts —— 单 Agent Orchestrator 的 LoopHost（宿主驱动 while 循环）。
//
// 锁四件事：
//   1. dev-review 正常路径：开发 → review fail → 修复 → review pass → 交付 → complete（每轮一个 turn，同一 session）；
//   2. 一轮结束没给 loop_report → blocked（不盲续）；
//   3. 同一步两个 loop_report → 只受理一份（只推进一轮）；
//   4. 崩溃恢复：排好的下一轮 pending delivery 在重启清单里 → recover 重新起轮，notice 里的 loop 状态与 notify 还原。

import { tmpdir } from 'node:os';
import type { LanguageModelV3StreamPart, LanguageModelV3StreamResult, LanguageModelV3Usage } from '@ai-sdk/provider';
import { MockLanguageModelV3 } from 'ai/test';
import { load } from 'js-yaml';
import { describe, expect, it } from 'vitest';

import { LOOP_REPORT_TOOL } from '@diy-agent/chat-tools';
import { BOT_A, HUMAN, makeChat, sleep, waitFor, type Harness } from './support/harness';

const usage: LanguageModelV3Usage = {
    inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 5, text: 5, reasoning: 0 },
};

function stream(parts: LanguageModelV3StreamPart[]): LanguageModelV3StreamResult {
    return {
        stream: new ReadableStream<LanguageModelV3StreamPart>({
            start(controller) {
                for (const part of parts) controller.enqueue(part);
                controller.close();
            },
        }),
    };
}

function sayAndStop(text: string): LanguageModelV3StreamResult {
    return stream([
        { type: 'stream-start', warnings: [] },
        { type: 'text-start', id: 't' },
        { type: 'text-delta', id: 't', delta: text },
        { type: 'text-end', id: 't' },
        { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage },
    ]);
}

function toolCalls(calls: Array<{ id: string; name: string; input: unknown }>): LanguageModelV3StreamResult {
    const parts: LanguageModelV3StreamPart[] = [{ type: 'stream-start', warnings: [] }];
    for (const call of calls) {
        const input = JSON.stringify(call.input);
        parts.push(
            { type: 'tool-input-start', id: call.id, toolName: call.name },
            { type: 'tool-input-delta', id: call.id, delta: input },
            { type: 'tool-input-end', id: call.id },
            { type: 'tool-call', toolCallId: call.id, toolName: call.name, input },
        );
    }
    parts.push({ type: 'finish', finishReason: { unified: 'tool-calls', raw: 'tool_calls' }, usage });
    return stream(parts);
}

function loopReport(input: Record<string, unknown>): LanguageModelV3StreamResult {
    return toolCalls([{ id: `r-${String(input['summary'])}`, name: LOOP_REPORT_TOOL, input }]);
}

/** 一个「卡在 gate 上的 tool call」流：先开流、等 gate 放行再吐工具调用（测运行中操作） */
function gatedToolCall(
    gate: Promise<void>,
    calls: Array<{ id: string; name: string; input: unknown }>,
): LanguageModelV3StreamResult {
    return {
        stream: new ReadableStream<LanguageModelV3StreamPart>({
            async start(controller) {
                controller.enqueue({ type: 'stream-start', warnings: [] });
                await gate;
                for (const call of calls) {
                    const input = JSON.stringify(call.input);
                    controller.enqueue({ type: 'tool-input-start', id: call.id, toolName: call.name });
                    controller.enqueue({ type: 'tool-input-delta', id: call.id, delta: input });
                    controller.enqueue({ type: 'tool-input-end', id: call.id });
                    controller.enqueue({ type: 'tool-call', toolCallId: call.id, toolName: call.name, input });
                }
                controller.enqueue({
                    type: 'finish',
                    finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
                    usage,
                });
                controller.close();
            },
        }),
    };
}

/** 一条模型调用收到的 user 消息里解析出的 yaml 信封（照 step-next.test 的写法） */
function envelopesOf(call: MockLanguageModelV3): Array<Record<string, unknown>> {
    const prompt =
        (call.doStreamCalls[0] as { prompt?: Array<{ role?: string; content?: unknown }> } | undefined)?.prompt ?? [];
    const texts = prompt
        .filter((message) => message.role === 'user')
        .map((message) => {
            const content = message.content;
            if (typeof content === 'string') return content;
            if (!Array.isArray(content)) return '';
            return (content as Array<{ type?: string; text?: string }>)
                .filter((part) => part.type === 'text' && typeof part.text === 'string')
                .map((part) => part.text as string)
                .join('');
        });
    return texts
        .map((text) => {
            try {
                return load(text) as unknown;
            } catch {
                return undefined;
            }
        })
        .filter(
            (parsed): parsed is Record<string, unknown> =>
                parsed !== undefined && typeof parsed === 'object' && !Array.isArray(parsed),
        );
}

function notices(h: Harness, kind: string) {
    return h.items().filter((item) => item.type === 'notice' && item.data.kind === kind);
}

// 2026-12-25 用户裁：Loop 停用（控制 API 注掉、运行时短路）—— 这组 loop 行为测试先 skip；恢复 loop 时改回 describe。
describe.skip('LoopHost × dev-review（宿主驱动的 while）', () => {
    it('开发 → review fail → 修复 → review pass → 交付 → complete（5 轮、同一 session）', async () => {
        let h!: Harness;
        h = await makeChat({
            realAgent: true,
            cwd: tmpdir(),
            mockStream: (call) => {
                if (call !== 0) return sayAndStop('不该多跑');
                const n = h.modelCalls.length;
                if (n === 1) return loopReport({ status: 'continue', summary: '开发完成' });
                if (n === 2)
                    return loopReport({
                        status: 'continue',
                        summary: '发现 1 个问题',
                        output: { verdict: 'fail', issues: ['缺测试'] },
                    });
                if (n === 3) return loopReport({ status: 'continue', summary: '修复完成' });
                if (n === 4)
                    return loopReport({ status: 'continue', summary: '复审通过', output: { verdict: 'pass' } });
                if (n === 5)
                    return loopReport({ status: 'continue', summary: '交付完成', output: { delivered: true } });
                return sayAndStop('不该多跑');
            },
        });
        const started = await (await h.chat.startLoop(BOT_A.id, 'dev-review', '实现 X'));
        expect(started.ok).toBe(true);
        await waitFor(
            () => notices(h, 'loop-end').some((item) => item.data.outcome === 'complete') && !h.chat.busy(),
            15_000,
        );

        // 五轮、五个不同 turnId、都 completed
        expect(h.modelCalls.length).toBe(5);
        const starts = h.events.filter((event) => event.kind === 'turn.start');
        expect(starts.length).toBe(5);
        expect(new Set(starts.map((event) => (event as { turnId?: string }).turnId)).size).toBe(5);
        const ends = h.events.filter((event) => event.kind === 'turn.end');
        expect(ends.map((event) => (event as { reason?: { type?: string } }).reason?.type)).toEqual([
            'completed',
            'completed',
            'completed',
            'completed',
            'completed',
        ]);

        // 5 条 loop notice（round 1..5，带策略快照）+ 1 条 loop-end(complete)
        const loopNotices = notices(h, 'loop');
        expect(loopNotices.map((item) => (item.data.loop as { round?: number } | undefined)?.round)).toEqual([
            1, 2, 3, 4, 5,
        ]);
        expect(notices(h, 'loop-end').map((item) => item.data.outcome)).toEqual(['complete']);

        // 第二轮 prompt：notify 是机器事件 kind=loop，文本是复审话术（不是 chat 人话）
        const envelopes = envelopesOf(h.modelCalls[1]!);
        const notify = envelopes.flatMap((p) =>
            Array.isArray(p['notify']) ? (p['notify'] as Array<Record<string, unknown>>) : [],
        );
        expect(notify.some((item) => item['kind'] === 'loop' && String(item['text'] ?? '').includes('【复审】'))).toBe(
            true,
        );

        // 下一轮 prompt 里真的有 loop_report 工具（工具常驻，但开关由 vars.loop.enabled 控制）
        expect(JSON.stringify(h.modelCalls[0]!.doStreamCalls[0] ?? {})).toContain(LOOP_REPORT_TOOL);
        // 首轮不再因「工具定义变了」触发自动换段压缩（工具常驻）
        expect(notices(h, 'compact-result')).toHaveLength(0);
    });

    it('一轮结束没给 loop_report → blocked（不盲续）', async () => {
        let h!: Harness;
        h = await makeChat({
            realAgent: true,
            cwd: tmpdir(),
            mockStream: () => sayAndStop('我只说了一句话'),
        });
        expect((await (await h.chat.startLoop(BOT_A.id, 'dev-review', '实现 X'))).ok).toBe(true);
        await waitFor(
            () => notices(h, 'loop-end').some((item) => item.data.outcome === 'blocked') && !h.chat.busy(),
            15_000,
        );
        expect(h.modelCalls.length).toBe(1);
        expect(notices(h, 'loop').length).toBe(1);
        expect(String(notices(h, 'loop-end')[0]!.data.text)).toContain('loop_report');
    });

    it('本轮异常结束 → 有限重试同一轮（不一步失败就断链）', async () => {
        let h!: Harness;
        h = await makeChat({
            realAgent: true,
            cwd: tmpdir(),
            mockStream: (call) => {
                if (call !== 0) return sayAndStop('不该多跑');
                const n = h.modelCalls.length;
                if (n === 1) {
                    // 不可重试的 401（turn-engine 不自动重发）→ 这一轮异常结束 → LoopHost 重试同一轮
                    return Promise.reject(
                        Object.assign(new Error('Unauthorized'), { name: 'AI_APICallError', statusCode: 401 }),
                    ) as unknown as LanguageModelV3StreamResult;
                }
                if (n === 2) return loopReport({ status: 'continue', summary: '开发完成（重试后）' });
                if (n === 3)
                    return loopReport({ status: 'continue', summary: '复审通过', output: { verdict: 'pass' } });
                if (n === 4)
                    return loopReport({ status: 'continue', summary: '交付完成', output: { delivered: true } });
                return sayAndStop('不该多跑');
            },
        });
        expect((await (await h.chat.startLoop(BOT_A.id, 'dev-review', '实现 X'))).ok).toBe(true);
        await waitFor(
            () => notices(h, 'loop-end').some((item) => item.data.outcome === 'complete') && !h.chat.busy(),
            15_000,
        );
        expect(h.modelCalls.length).toBe(4);
        // loop notice：round 1（首跑）→ round 1（重试 1）→ round 2 → round 3
        const loopNotices = notices(h, 'loop');
        expect(loopNotices.map((item) => (item.data.loop as { round?: number } | undefined)?.round)).toEqual([
            1, 1, 2, 3,
        ]);
        expect((loopNotices[1]!.data.loop as { retries?: number }).retries).toBe(1);
        // 重试轮收到的指令带重试说明（说清上一轮为什么异常结束）
        const envelopes = envelopesOf(h.modelCalls[1]!);
        const notify = envelopes.flatMap((p) =>
            Array.isArray(p['notify']) ? (p['notify'] as Array<Record<string, unknown>>) : [],
        );
        expect(
            notify.some((item) => item['kind'] === 'loop' && String(item['text'] ?? '').includes('【重试说明】')),
        ).toBe(true);
    });

    it('异常连续发生 → 重试上限后 blocked（不无限重跑）', async () => {
        let h!: Harness;
        h = await makeChat({
            realAgent: true,
            cwd: tmpdir(),
            mockStream: () =>
                Promise.reject(
                    Object.assign(new Error('Unauthorized'), { name: 'AI_APICallError', statusCode: 401 }),
                ) as unknown as LanguageModelV3StreamResult,
        });
        expect((await (await h.chat.startLoop(BOT_A.id, 'dev-review', '实现 X'))).ok).toBe(true);
        await waitFor(
            () => notices(h, 'loop-end').some((item) => item.data.outcome === 'blocked') && !h.chat.busy(),
            15_000,
        );
        expect(h.modelCalls.length).toBe(3); // 1 次首跑 + 2 次重试
        expect(notices(h, 'loop').length).toBe(3);
        expect(String(notices(h, 'loop-end')[0]!.data.text)).toContain('已重试 2 次');
    });

    it('同一步两个 loop_report ⇒ 只受理一份（只推进一轮）', async () => {
        let h!: Harness;
        h = await makeChat({
            realAgent: true,
            cwd: tmpdir(),
            mockStream: (call) => {
                if (call !== 0) return sayAndStop('不该多跑');
                const n = h.modelCalls.length;
                if (n === 1) {
                    return toolCalls([
                        { id: 'a', name: LOOP_REPORT_TOOL, input: { status: 'continue', summary: '第一份' } },
                        { id: 'b', name: LOOP_REPORT_TOOL, input: { status: 'continue', summary: '第二份' } },
                    ]);
                }
                if (n === 2) return loopReport({ status: 'continue', summary: '通过', output: { verdict: 'pass' } });
                if (n === 3) return loopReport({ status: 'continue', summary: '完成', output: { delivered: true } });
                return sayAndStop('不该多跑');
            },
        });
        expect((await (await h.chat.startLoop(BOT_A.id, 'dev-review', '实现 X'))).ok).toBe(true);
        await waitFor(
            () => notices(h, 'loop-end').some((item) => item.data.outcome === 'complete') && !h.chat.busy(),
            15_000,
        );
        expect(h.modelCalls.length).toBe(3); // dev → review → deliver（没被第二份报告多推一轮）
    });

    it('崩溃恢复：pending delivery 在清单里，recover 重起该轮并还原 loop 状态（notify: loop）', async () => {
        let h!: Harness;
        h = await makeChat({
            realAgent: true,
            cwd: tmpdir(),
            mockStream: (call) => {
                if (call !== 0) return sayAndStop('不该多跑');
                const n = h.modelCalls.length;
                if (n === 1) return loopReport({ status: 'continue', summary: '开发完成' });
                if (n === 2) return loopReport({ status: 'continue', summary: '通过', output: { verdict: 'pass' } });
                if (n === 3) return loopReport({ status: 'continue', summary: '完成', output: { delivered: true } });
                return sayAndStop('不该多跑');
            },
        });
        const started = await (await h.chat.startLoop(BOT_A.id, 'dev-review', '实现 X'));
        expect(started.ok).toBe(true);
        await waitFor(
            () => notices(h, 'loop-end').some((item) => item.data.outcome === 'complete') && !h.chat.busy(),
            15_000,
        );

        // 造「崩在第 1 轮投递还 pending」：把第 1 轮 loop notice 的投递退回 pending
        const first = notices(h, 'loop')[0]!;
        const delivery = h.store.listDeliveries(h.spec.id).find((d) => d.messageId === first.id)!;
        h.store.setDelivery({
            chatId: h.spec.id,
            messageId: first.id,
            botId: delivery.botId,
            state: 'pending',
        });
        expect(h.store.interruptedByChat(Date.now() + 10)[h.spec.id]).toBeGreaterThanOrEqual(1);

        const restarted = await makeChat({
            store: h.store,
            spec: h.spec,
            realAgent: true,
            cwd: tmpdir(),
            mockStream: () => loopReport({ status: 'blocked', summary: '需要人介入' }),
        });
        void (await restarted.chat.recover());
        await waitFor(async () => restarted.modelCalls.length >= 1, 15_000);
        await waitFor(async () => !restarted.chat.busy(), 15_000);

        // 恢复的这轮：notify 是 kind=loop（第 1 轮开发话术），有 loop_report 工具
        const envelopes = envelopesOf(restarted.modelCalls[0]!);
        const notify = envelopes.flatMap((p) =>
            Array.isArray(p['notify']) ? (p['notify'] as Array<Record<string, unknown>>) : [],
        );
        expect(
            notify.some((item) => item['kind'] === 'loop' && String(item['text'] ?? '').includes('【第 1 轮 · 开发】')),
        ).toBe(true);
        expect(JSON.stringify(restarted.modelCalls[0]!.doStreamCalls[0] ?? {})).toContain(LOOP_REPORT_TOOL);

        // 报告的 blocked 被受理 → 落 loop-end(blocked)
        const restartedItems = h.store.itemsOf(h.spec.id, 0);
        expect(
            restartedItems.some(
                (item) => item.type === 'notice' && item.data.kind === 'loop-end' && item.data.outcome === 'blocked',
            ),
        ).toBe(true);
    });

    it('人发的 /loop 命令原文落时间线（quiet 不叫醒；与第 1 轮 notice 同 turn）', async () => {
        let h!: Harness;
        h = await makeChat({
            realAgent: true,
            cwd: tmpdir(),
            mockStream: () => loopReport({ status: 'blocked', summary: '停下' }),
        });
        const cmd = '/loop:dev-review 测试loop，运转2次输出日期停下';
        const started = await (await h.chat.startLoop(BOT_A.id, 'dev-review', '测试loop，运转2次输出日期停下', cmd));
        expect(started.ok).toBe(true);
        await waitFor(
            () => notices(h, 'loop-end').some((item) => item.data.outcome === 'blocked') && !h.chat.busy(),
            15_000,
        );
        const humanItems = h.items().filter((item) => item.type === 'chat' && item.author?.role === 'human');
        // 命令原文保留（不加工），只在时间线里留痕：不额外叫醒一轮（模型只跑 1 次）
        expect(humanItems).toHaveLength(1);
        expect(humanItems[0]!.data.text).toBe(cmd);
        expect(h.modelCalls.length).toBe(1);
        // 与第 1 轮 notice 同一个 turn（界面把命令和第 1 轮并成一轮）
        const firstNotice = notices(h, 'loop')[0]!;
        expect(humanItems[0]!.turnId).toBe(firstNotice.turnId);
        // 命令这条是 quiet（不按 @ 路由叫醒人），target 上留了给人看的回执
        expect(humanItems[0]!.target.recipients).toEqual([]);
        expect(humanItems[0]!.target.reason).toContain('已起循环');
    });

    it('普通对话：loop_report 也在工具表里（常驻），但开关关着调用会报错', async () => {
        let h!: Harness;
        h = await makeChat({
            realAgent: true,
            cwd: tmpdir(),
            mockStream: () => {
                if (h.modelCalls.length === 1) {
                    return loopReport({ status: 'continue', summary: '普通对话里不该受理' });
                }
                return sayAndStop('好');
            },
        });
        await h.chat.say({ text: '你好', author: HUMAN });
        const promptText = JSON.stringify(h.modelCalls[0]!.doStreamCalls[0] ?? {});
        expect(promptText).toContain(LOOP_REPORT_TOOL);
        // 普通对话里开关关着（vars.loop.mode = normal, enabled = false）
        expect(promptText).toContain('\\"mode\\":\\"normal\\"');
        expect(promptText).toContain('\\"enabled\\":false');
        // 调用被拒（开关未开）→ 没有受理、也不会排下一轮
        expect(JSON.stringify(h.items())).toContain('对话模式开关未开启');
        expect(notices(h, 'loop')).toHaveLength(0);
        expect((await h.chat.loopState())).toEqual({ mode: 'normal', active: false });
    }, 15_000);

    it('open 策略：没报 loop_report 的普通回复自然结束循环（不叫受阻），自动退回普通模式', async () => {
        let h!: Harness;
        h = await makeChat({
            realAgent: true,
            cwd: tmpdir(),
            mockStream: () => sayAndStop('你好呀，随便聊聊～'),
        });
        const started = await (await h.chat.startLoop(BOT_A.id, 'open', '你好'));
        expect(started.ok).toBe(true);
        await waitFor(
            () => notices(h, 'loop-end').some((item) => item.data.outcome === 'exited') && !h.chat.busy(),
            15_000,
        );
        expect((await h.chat.loopState())).toEqual({ mode: 'normal', active: false });
        // 首轮不因工具变化触发压缩
        expect(notices(h, 'compact-result')).toHaveLength(0);
        // 指令只说能力（不限定开发流程）
        const promptText = JSON.stringify(h.modelCalls[0]!.doStreamCalls[0] ?? {});
        expect(promptText).toContain('写一首曲子');
        expect(promptText).toContain('loop_report');
        // 上下文变量开关：循环轮里 vars.loop = { mode: loop, enabled: true }
        expect(promptText).toContain('\\"mode\\":\\"loop\\"');
        expect(promptText).toContain('\\"enabled\\":true');
        // 首轮结束没报报告：静默退出（exited），不是受阻
        expect(notices(h, 'loop-end')[0]!.data.outcome).toBe('exited');
    });

    it('Loop 模式（房间状态）：切到 loop / 循环结束自动退回普通', async () => {
        let h!: Harness;
        h = await makeChat({
            realAgent: true,
            cwd: tmpdir(),
            mockStream: () => loopReport({ status: 'blocked', summary: '完成' }),
        });
        expect((await h.chat.loopState())).toEqual({ mode: 'normal', active: false });

        (await h.chat.setLoopMode('loop'));
        expect((await h.chat.loopState())).toEqual({ mode: 'loop', active: false, policyId: 'open' });
        expect(h.events.some((event) => event.kind === 'loop.mode' && event.state.mode === 'loop')).toBe(true);

        const started = await (await h.chat.startLoop(BOT_A.id, 'dev-review', '任务'));
        expect(started.ok).toBe(true);
        expect((await h.chat.loopState())).toMatchObject({ mode: 'loop', active: true, round: 1 });
        await waitFor(
            () => notices(h, 'loop-end').some((item) => item.data.outcome === 'blocked') && !h.chat.busy(),
            15_000,
        );
        // 循环结束（blocked）= bot 自动退出 Loop 模式
        expect((await h.chat.loopState())).toEqual({ mode: 'normal', active: false });
        expect(h.events.some((event) => event.kind === 'loop.mode' && event.state.mode === 'normal')).toBe(true);
    });

    it('01a277e6 复现：loop 轮在跑时排进 job-done 通知 → 各占各的 turn，loop_report 照常受理不悬空', async () => {
        let h!: Harness;
        h = await makeChat({
            realAgent: true,
            cwd: tmpdir(),
            mockStream: (call) => {
                if (call !== 0) return sayAndStop('不该多跑');
                const n = h.modelCalls.length;
                if (n === 1) return loopReport({ status: 'continue', summary: '开发完成' });
                if (n === 2) {
                    // 第 2 轮正在跑时，一条作业结束通知排进队列（它带着自己的新 turn）
                    void h.chat.notifyJobDone({ chatId: h.chat.id, botId: BOT_A.id }, {
                        taskUri: `task:data-1#${BOT_A.id}`,
                        text: 'sha.sh check 结束（退出码 0）',
                        notify: { kind: 'job-done', run: 'run-1', state: 'exited', exitCode: 0 },
                        run: { id: 'run-1' },
                    } as never);
                    return loopReport({
                        status: 'continue',
                        summary: '发现 1 个问题',
                        output: { verdict: 'fail', issues: ['缺测试'] },
                    });
                }
                if (n === 3) return sayAndStop('作业通知这轮说一句');
                if (n === 4) return loopReport({ status: 'continue', summary: '修复完成' });
                if (n === 5)
                    return loopReport({ status: 'continue', summary: '复审通过', output: { verdict: 'pass' } });
                if (n === 6)
                    return loopReport({ status: 'continue', summary: '交付完成', output: { delivered: true } });
                return sayAndStop('不该多跑');
            },
        });
        expect((await (await h.chat.startLoop(BOT_A.id, 'dev-review', '实现 X'))).ok).toBe(true);
        await waitFor(
            () => notices(h, 'loop-end').some((item) => item.data.outcome === 'complete') && !h.chat.busy(),
            20_000,
        );
        // 5 轮循环全跑完（第 2 轮的报告被受理 → 修复 → 复审 → 交付），没被 job-done 抢 turn 弄断
        expect(notices(h, 'loop').map((item) => (item.data.loop as { round?: number } | undefined)?.round)).toEqual([
            1, 2, 3, 4, 5,
        ]);
        expect(h.modelCalls.length).toBe(6);
        // job-done 通知与它前后的 loop 轮各占各的 turn（不再被并进同一轮吞掉）
        const jobNotice = h.items().find((item) => item.type === 'notice' && item.data.kind === 'job-done');
        expect(jobNotice).toBeDefined();
        const loopNotices = notices(h, 'loop');
        expect(jobNotice!.turnId).not.toBe(loopNotices[1]!.turnId);
        expect(jobNotice!.turnId).not.toBe(loopNotices[2]!.turnId);
    });

    it('startLoop 遇已有 loop：先收尾旧循环（loop-end exited），再起新循环不静默覆盖', async () => {
        const h = await makeChat({ hang: true });
        expect((await (await h.chat.startLoop(BOT_A.id, 'dev-review', '旧任务'))).ok).toBe(true);
        await waitFor(async () => h.chat.busy(), 5_000);
        expect(notices(h, 'loop')).toHaveLength(1);

        // 第二条循环接管：旧循环先落 loop-end exited（不静默覆盖）
        expect((await (await h.chat.startLoop(BOT_A.id, 'dev-review', '新任务'))).ok).toBe(true);
        await waitFor(async () => notices(h, 'loop-end').some((item) => item.data.outcome === 'exited'), 10_000);
        expect(notices(h, 'loop')).toHaveLength(2);
        expect(String(notices(h, 'loop')[1]!.data.text)).toContain('新任务');
        const ended = notices(h, 'loop-end');
        expect(ended).toHaveLength(1);
        expect(String(ended[0]!.data.text)).toContain('接管');
        await sleep(50);
        // 旧轮被 cancel 后的 turn.end（turnId 属旧循环）不会再多发一条 loop-end / 误伤新循环
        expect(notices(h, 'loop-end')).toHaveLength(1);
        expect((await h.chat.loopState())).toMatchObject({ mode: 'loop', active: true, policyId: 'dev-review', round: 1 });
        (await h.chat.setLoopMode('normal'));
        await waitFor(async () => !h.chat.busy(), 10_000);
    });

    it('Loop 模式：手工切回普通 = 退出并停掉在跑的轮（loop-end exited）', async () => {
        const h = await makeChat({ hang: true });
        const started = await (await h.chat.startLoop(BOT_A.id, 'dev-review', '任务'));
        expect(started.ok).toBe(true);
        (await h.chat.setLoopMode('loop'));
        // 等这一轮真的开始跑再退（不然 cancel 打在空处）
        await waitFor(async () => h.chat.busy(), 5_000);
        (await h.chat.setLoopMode('normal'));
        expect((await h.chat.loopState())).toEqual({ mode: 'normal', active: false });
        await waitFor(async () => !h.chat.busy(), 10_000);
        expect(notices(h, 'loop-end').some((item) => item.data.outcome === 'exited')).toBe(true);
        // 已投出去的那一轮投递不会再挂着 pending；退出后不会再自己冒出新的一轮
        const first = notices(h, 'loop')[0]!;
        expect(h.store.listDeliveries(h.spec.id).some((d) => d.state === 'pending' && d.messageId === first.id)).toBe(
            false,
        );
    });

    it('Loop 模式选择工作模式（policyId）：选中记住、未知模式被拒、open 策略的 next 进下一轮指令', async () => {
        let h!: Harness;
        h = await makeChat({
            realAgent: true,
            cwd: tmpdir(),
            mockStream: () => {
                const n = h.modelCalls.length;
                if (n === 1) {
                    return loopReport({ status: 'continue', summary: '第一轮做完', next: '第二轮请做 B 并验证' });
                }
                return loopReport({ status: 'complete', summary: '都做完了' });
            },
        });
        // 未知模式被拒（不静默当成缺省模式）
        expect((await h.chat.setLoopMode('loop', 'no-such-mode'))).toMatchObject({ ok: false });
        expect((await h.chat.loopState())).toEqual({ mode: 'normal', active: false });
        // 选中 dev-review：待命状态就带着选中的 policyId
        expect((await h.chat.setLoopMode('loop', 'dev-review'))).toEqual({ ok: true });
        expect((await h.chat.loopState())).toEqual({ mode: 'loop', active: false, policyId: 'dev-review' });
        // 换回 open 并起循环：loop_report.next 逐字进下一轮指令
        expect((await h.chat.setLoopMode('loop', 'open'))).toEqual({ ok: true });
        expect((await (await h.chat.startLoop(BOT_A.id, 'open', '任务'))).ok).toBe(true);
        await waitFor(
            () => notices(h, 'loop-end').some((item) => item.data.outcome === 'complete') && !h.chat.busy(),
            15_000,
        );
        const rounds = notices(h, 'loop');
        expect(rounds).toHaveLength(2);
        expect(String(rounds[1]!.data.text)).toContain('【下一步指令】');
        expect(String(rounds[1]!.data.text)).toContain('第二轮请做 B 并验证');
        // 下一轮模型真的收到了这句指令
        expect(JSON.stringify(h.modelCalls[1]!.doStreamCalls[0] ?? {})).toContain('第二轮请做 B 并验证');
    });

    it('Loop 模式 armed：普通 say（人发消息）按选中的策略起循环，结束后回普通', async () => {
        let h!: Harness;
        h = await makeChat({
            realAgent: true,
            cwd: tmpdir(),
            mockStream: () => {
                const n = h.modelCalls.length;
                if (n === 1) return loopReport({ status: 'continue', summary: '开发完成' });
                if (n === 2)
                    return loopReport({ status: 'continue', summary: '复审通过', output: { verdict: 'pass' } });
                if (n === 3)
                    return loopReport({ status: 'continue', summary: '交付完成', output: { delivered: true } });
                return sayAndStop('不该多跑');
            },
        });
        expect((await h.chat.setLoopMode('loop', 'dev-review'))).toEqual({ ok: true });
        // 消息本身还是普通消息（不是命令、不带 loop 参数）
        await h.chat.say({ text: '任务：实现 X', author: HUMAN });
        await waitFor(
            () => notices(h, 'loop-end').some((item) => item.data.outcome === 'complete') && !h.chat.busy(),
            15_000,
        );
        expect(notices(h, 'loop')).toHaveLength(3);
        expect(notices(h, 'loop')[0]!.data.loop).toMatchObject({ policyId: 'dev-review', round: 1 });
        const promptText = JSON.stringify(h.modelCalls[0]!.doStreamCalls[0] ?? {});
        expect(promptText).toContain('\\"mode\\":\\"loop\\"');
        expect(promptText).toContain('\\"enabled\\":true');
        expect(promptText).toContain('任务：实现 X');
        // 循环结束自动退回普通模式
        expect((await h.chat.loopState())).toEqual({ mode: 'normal', active: false });
    }, 20_000);

    it('Loop 模式 armed：回答 ask（settleAsk 入口）也起循环，不再落普通轮', async () => {
        let h!: Harness;
        h = await makeChat({
            realAgent: true,
            cwd: tmpdir(),
            mockStream: () => {
                const n = h.modelCalls.length;
                if (n === 1) {
                    return toolCalls([
                        {
                            id: 'c-ask',
                            name: 'ask',
                            input: {
                                question: '选哪个？',
                                kind: 'choice',
                                options: [{ value: 'a', label: 'A' }],
                            },
                        },
                    ]);
                }
                if (n === 2) return loopReport({ status: 'continue', summary: '开发完成' });
                if (n === 3)
                    return loopReport({ status: 'continue', summary: '复审通过', output: { verdict: 'pass' } });
                if (n === 4)
                    return loopReport({ status: 'continue', summary: '交付完成', output: { delivered: true } });
                return sayAndStop('不该多跑');
            },
        });
        void h.chat.say({ text: '先问我', author: HUMAN });
        await waitFor(async () => h.chat.pendingAsks() === 1 && !h.chat.busy(), 15_000);
        const askId = h.chat.pendingAskRequests()[0]!.askId;
        expect((await h.chat.setLoopMode('loop', 'dev-review'))).toEqual({ ok: true });
        expect(h.chat.answerAsk(askId, { answers: [{ id: 'q1', values: ['a'], text: '就 A' }] })).toEqual({
            ok: true,
        });
        await waitFor(
            () => notices(h, 'loop-end').some((item) => item.data.outcome === 'complete') && !h.chat.busy(),
            15_000,
        );
        // 回答之后起的是循环轮（vars.loop.enabled=true），不是普通轮
        expect(notices(h, 'loop')).toHaveLength(3);
        expect(notices(h, 'loop')[0]!.data.loop).toMatchObject({ policyId: 'dev-review', round: 1 });
        const promptText = JSON.stringify(h.modelCalls[1]!.doStreamCalls[0] ?? {});
        expect(promptText).toContain('\\"mode\\":\\"loop\\"');
        expect(promptText).toContain('\\"enabled\\":true');
        expect(promptText).toContain('就 A');
    }, 20_000);

    it('Loop 模式 armed：bot 发来的消息（post_message 形状）也起循环，作者 / 来源照原样留痕；quiet 事件不触发', async () => {
        let h!: Harness;
        h = await makeChat({
            realAgent: true,
            cwd: tmpdir(),
            mockStream: () => {
                const n = h.modelCalls.length;
                if (n === 1) return loopReport({ status: 'complete', summary: '委派做完了' });
                return sayAndStop('不该多跑');
            },
        });
        expect((await h.chat.setLoopMode('loop', 'open'))).toEqual({ ok: true });
        // 系统事件（quiet）不触发循环
        await h.chat.sayEvent({ text: '账本变了一条', kind: 'event' });
        await sleep(50);
        expect(notices(h, 'loop')).toHaveLength(0);

        const delegator = { id: BOT_A.id, name: BOT_A.name, color: BOT_A.color, role: 'bot' as const };
        await h.chat.say({
            text: '委派任务：实现 Y',
            author: delegator,
            kind: 'bot',
            origin: { chatId: 'chat-parent', botId: 'bot-parent', name: '上级房间' },
            awaitRecipients: false,
        });
        await waitFor(
            () => notices(h, 'loop-end').some((item) => item.data.outcome === 'complete') && !h.chat.busy(),
            15_000,
        );
        expect(notices(h, 'loop')).toHaveLength(1);
        // 原消息留痕：作者是那个 bot（不是冒充人）、跨房间来源还在
        const command = h.items().find((item) => item.type === 'chat' && String(item.data.text) === '委派任务：实现 Y');
        expect(command?.author?.role).toBe('bot');
        expect(command?.origin).toMatchObject({ chatId: 'chat-parent', name: '上级房间' });
    });

    it('运行中切到 Loop（普通轮在跑）：不取消不重启，策略首轮指令像插话从下一 step 起投', async () => {
        let h!: Harness;
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        h = await makeChat({
            realAgent: true,
            cwd: tmpdir(),
            mockStream: (step) => {
                if (step === 0) {
                    return gatedToolCall(gate, [
                        {
                            id: 'c-1',
                            name: 'bash',
                            input: { description: 'noop', command: 'true', cwd: '/tmp' },
                        },
                    ]);
                }
                return loopReport({ status: 'complete', summary: '完了' });
            },
        });
        void h.chat.say({ text: '帮我做个事', author: HUMAN });
        await waitFor(async () => h.modelCalls.length === 1 && h.modelCalls[0]!.doStreamCalls.length >= 1, 10_000);
        // 轮正在跑时切到 Loop：不取消、不新开轮
        expect((await h.chat.setLoopMode('loop', 'open'))).toEqual({ ok: true });
        expect((await h.chat.loopState())).toMatchObject({ mode: 'loop', active: true, policyId: 'open', round: 1 });
        release();
        await waitFor(
            () => notices(h, 'loop-end').some((item) => item.data.outcome === 'complete') && !h.chat.busy(),
            15_000,
        );
        // 同一轮跑完（一次 model、两步；没被 cancel 重开）
        expect(h.modelCalls).toHaveLength(1);
        expect(h.modelCalls[0]!.doStreamCalls.length).toBe(2);
        // 下一 step 模型看到 vars.loop.enabled=true + 策略首轮指令（带上了开这一轮的任务原文）
        const step1Prompt = JSON.stringify(h.modelCalls[0]!.doStreamCalls[1] ?? {});
        expect(step1Prompt).toContain('\\"mode\\":\\"loop\\"');
        expect(step1Prompt).toContain('\\"enabled\\":true');
        expect(step1Prompt).toContain('帮我做个事');
        // 第 1 轮 loop notice 与这轮同一个 turn；循环结束回普通
        const userItem = h.items().find((item) => item.type === 'chat' && item.data.text === '帮我做个事');
        expect(notices(h, 'loop')).toHaveLength(1);
        expect(notices(h, 'loop')[0]!.data.loop).toMatchObject({ policyId: 'open', round: 1 });
        expect(notices(h, 'loop')[0]!.turnId).toBe(userItem!.turnId);
        expect((await h.chat.loopState())).toEqual({ mode: 'normal', active: false });
    }, 25_000);

    it('运行中换 Loop 工作模式（open → dev-review）：旧循环按接管收尾，新策略首轮指令从下一 step 起投', async () => {
        let h!: Harness;
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        h = await makeChat({
            realAgent: true,
            cwd: tmpdir(),
            mockStream: (step) => {
                const n = h.modelCalls.length;
                if (n === 1) {
                    if (step === 0) {
                        return gatedToolCall(gate, [
                            {
                                id: 'c-1',
                                name: 'bash',
                                input: { description: 'noop', command: 'true', cwd: '/tmp' },
                            },
                        ]);
                    }
                    return loopReport({ status: 'continue', summary: '开发完成' });
                }
                if (n === 2)
                    return loopReport({ status: 'continue', summary: '复审通过', output: { verdict: 'pass' } });
                if (n === 3)
                    return loopReport({ status: 'continue', summary: '交付完成', output: { delivered: true } });
                return sayAndStop('不该多跑');
            },
        });
        expect((await (await h.chat.startLoop(BOT_A.id, 'open', '原任务'))).ok).toBe(true);
        await waitFor(async () => h.modelCalls.length === 1 && h.modelCalls[0]!.doStreamCalls.length >= 1, 10_000);
        // 循环轮正在跑时换到 dev-review
        expect((await h.chat.setLoopMode('loop', 'dev-review'))).toEqual({ ok: true });
        release();
        await waitFor(
            () => notices(h, 'loop-end').some((item) => item.data.outcome === 'complete') && !h.chat.busy(),
            20_000,
        );
        // 旧循环被接管（exited），新循环 dev-review 跑完 3 轮（同一轮先当成第 1 轮）
        expect(notices(h, 'loop-end').some((item) => item.data.outcome === 'exited')).toBe(true);
        const rounds = notices(h, 'loop').map(
            (item) => (item.data.loop as { policyId?: string; round?: number }) ?? {},
        );
        expect(rounds.filter((r) => r.policyId === 'dev-review').map((r) => r.round)).toEqual([1, 2, 3]);
        expect(h.modelCalls).toHaveLength(3);
        const step1Prompt = JSON.stringify(h.modelCalls[0]!.doStreamCalls[1] ?? {});
        expect(step1Prompt).toContain('\\"mode\\":\\"loop\\"');
        expect(step1Prompt).toContain('\\"enabled\\":true');
        expect(step1Prompt).toContain('第 1 轮 · 开发');
    }, 30_000);
});
