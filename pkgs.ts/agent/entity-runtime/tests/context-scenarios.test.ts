// context-scenarios.test.ts —— 上下文/缓存链路的**可读场景测试**（2026-12-18）。
//
// 读法就是剧本：given 一个房间 → when 发一句 / 注入故障 / 换策略 → then 看**结构化请求视图**
// 与换段语义记录（不做 JSON.stringify + substring 猜）。
//
// 覆盖两件事：
//   ① 三种呈现策略（envelope-in-system / help-in-system / all-in-first-user）同一套契约：
//      段内前缀逐条字节连续、变量变化只追加一条 user 增量、重启逐字复用；
//   ② typed 故障注入（ContextFaultDigest）：已发现的不可控/help/压缩换段 → known reset（不报 bug）；
//      未检出的前缀破坏 → 无 reset 记录（成本归因判 self / 真 bug）。

import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { MockLanguageModelV3 } from 'ai/test';
import { describe, expect, it } from 'vitest';

import { PRESENTATION_STRATEGIES } from '@diy-agent/context';
import { assertWireContinuity, type WireStep } from '@diy-agent/context/testing';

import { readContextCompactions } from '../src/context-compactions';
import type { ContextFaultAction, ContextFaultDigest } from '../src/context-faults';
import { BOT_A, HUMAN, makeChat, waitFor } from './support/harness';

// ── 可读请求视图（结构化，不只是字符串）─────────────────────────────

interface MessageView {
    readonly role: string;
    readonly text: string;
}

interface RequestView {
    /** system 消息拼起来的全文（没有 = ''） */
    readonly system: string;
    readonly messages: readonly MessageView[];
    /** 非 system 的消息正文（按顺序） */
    readonly bodyTexts: readonly string[];
    /** 整份请求的字节连续性视图（assertWireContinuity 用） */
    readonly wire: WireStep;
}

function textOfContent(content: unknown): string {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    return (content as Array<{ type?: string; text?: string }>)
        .filter((part) => part.type === 'text' && typeof part.text === 'string')
        .map((part) => part.text as string)
        .join('');
}

function requestOf(call: MockLanguageModelV3): RequestView {
    const raw = call.doStreamCalls[0]?.prompt ?? [];
    const messages: MessageView[] = (raw as Array<{ role: string; content: unknown }>).map((msg) => ({
        role: msg.role,
        text: textOfContent(msg.content),
    }));
    const system = messages
        .filter((m) => m.role === 'system')
        .map((m) => m.text)
        .join('\n');
    return {
        system,
        messages,
        bodyTexts: messages.filter((m) => m.role !== 'system').map((m) => m.text),
        wire: { system, messages: raw },
    };
}

// ── 故障注入器（测试用的手控版；与 dev 面板同一份接口）────────────────

function makeFaultDigest() {
    let strategy: 'envelope-in-system' | 'help-in-system' | 'all-in-first-user' | undefined;
    const queue: ContextFaultAction[] = [];
    let undetected = 0;
    const digest: ContextFaultDigest = {
        strategy: () => strategy,
        take: () => queue.shift() ?? null,
        takeUndetectedBreak: () => {
            if (undetected <= 0) return false;
            undetected -= 1;
            return true;
        },
    };
    return {
        digest,
        switchStrategy(next: typeof strategy) {
            strategy = next;
        },
        inject(action: ContextFaultAction) {
            queue.push(action);
        },
        breakNextRequest() {
            undetected += 1;
        },
    };
}

// ── 场景夹具：一个真实 BotRuntime + mock 模型；say() 等这一轮收尾 ─────

interface ScenarioOptions {
    strategy?: 'envelope-in-system' | 'help-in-system' | 'all-in-first-user';
}

async function openScenario(options: ScenarioOptions = {}) {
    const cwd = mkdtempSync(join(tmpdir(), 'ctx-scenario-'));
    writeFileSync(join(cwd, 'AGENTS.md'), '规则：改代码先开 worktree。\n');
    const faults = makeFaultDigest();
    const h = await makeChat({
        realAgent: true,
        cwd,
        mockReply: '好',
        ...(options.strategy === undefined ? {} : { presentationStrategy: () => options.strategy }),
        contextFaults: faults.digest,
    });
    const requests: RequestView[] = [];
    const readNew = (from: number): void => {
        for (let i = from; i < h.modelCalls.length; i += 1) requests.push(requestOf(h.modelCalls[i]!));
    };
    /** 发一句话并等这一轮收尾（含新产生的全部请求） */
    const say = async (text: string): Promise<void> => {
        const before = h.modelCalls.length;
        await h.chat.say({ text: `@diy ${text}`, author: HUMAN });
        await waitFor(async () => h.modelCalls.length > before, 8_000);
        await waitFor(async () => !h.chat.busy(), 8_000);
        readNew(before);
    };
    const resets = () => h.store.sessionJournal(BOT_A.id).loadContextState?.()?.resets ?? [];
    return { cwd, h, faults, requests, say, resets, firstRequest: () => requests[0]!, lastRequest: () => requests.at(-1)! };
}

/** 模拟「重启」：同一个 store 重建 BotRuntime（保留 cwd/策略/故障注入） */
async function restartOf(opts: Awaited<ReturnType<typeof openScenario>>, extra: ScenarioOptions = {}) {
    return await makeChat({
        realAgent: true,
        cwd: opts.cwd,
        mockReply: '好',
        store: opts.h.store,
        spec: opts.h.spec,
        ...(extra.strategy === undefined ? {} : { presentationStrategy: () => extra.strategy }),
    });
}

// ── ① 三种呈现策略：同一套缓存契约 ──────────────────────────────────

describe.each(PRESENTATION_STRATEGIES)('呈现策略 = %s', (strategy) => {
    it('首请求：内容落在该策略的位置上', async () => {
        const s = await openScenario({ strategy });
        await s.say('第一句');
        const req = s.firstRequest();
        const body = req.bodyTexts.join('\n');
        const contains = (text: string): boolean => req.system.includes(text) || body.includes(text);
        expect(contains('规则：改代码先开 worktree')).toBe(true);
        if (strategy === 'envelope-in-system') {
            expect(req.system).toContain('"vars":');
            expect(req.system).toContain('规则：改代码先开 worktree');
        } else if (strategy === 'help-in-system') {
            expect(req.system).not.toContain('规则：改代码先开 worktree');
            // 首条 user 消息是初始上下文全量（vars）
            expect(req.bodyTexts[0]).toContain('"vars":');
            expect(req.bodyTexts[0]).toContain('规则：改代码先开 worktree');
        } else {
            expect(req.system).not.toContain('"vars":');
            expect(req.bodyTexts[0]).toContain('"help":');
            expect(req.bodyTexts[0]).toContain('"vars":');
        }
    });

    it('改变量（journal 追加）：前缀逐条字节连续，只多出尾部增量', async () => {
        const s = await openScenario({ strategy });
        await s.say('第一句');
        const before = s.firstRequest();
        s.h.store.appendJournal(s.h.spec.id, { kind: 'decision', text: '场景里加的新决定' });
        await s.say('第二句');
        const after = s.lastRequest();

        expect(after.system).toBe(before.system); // 段内 system 逐字不变
        const added = after.messages.length - before.messages.length;
        expect(added).toBeGreaterThan(0);
        expect(added).toBeLessThanOrEqual(6);
        expect(() => assertWireContinuity(before.wire, after.wire, { maxAdded: 6 })).not.toThrow();
        // 变化以 user 增量出现（不是重写历史）
        expect(after.bodyTexts.some((text) => text.includes('场景里加的新决定'))).toBe(true);
    });

    it('重启：同策略逐字复用段首（内容不变、没有任何 reset 记录）', async () => {
        const s = await openScenario({ strategy });
        await s.say('第一句');
        const before = s.firstRequest();
        const restarted = await restartOf(s, { strategy });
        await restarted.chat.say({ text: '@diy 重启后第一句', author: HUMAN });
        await waitFor(async () => restarted.modelCalls.length >= 1, 8_000);
        await waitFor(async () => !restarted.chat.busy(), 8_000);
        const after = requestOf(restarted.modelCalls[0]!);
        expect(after.system).toBe(before.system);
        expect(() => assertWireContinuity(before.wire, after.wire, { maxAdded: 6 })).not.toThrow();
        expect(restarted.store.sessionJournal(BOT_A.id).loadContextState?.()?.resets ?? []).toHaveLength(0);
    });
});

// ── ② 混沌故障注入：known reset vs 未检出的前缀破坏 ────────────────

describe('typed 故障注入（ContextFaultDigest）', () => {
    it('不可控前缀变更（已发现）→ 自动压缩 0 轮 + 自查指令 + known reset（uncontrolled-change）', async () => {
        const s = await openScenario();
        await s.say('第一句');
        s.faults.inject({ kind: 'uncontrolled-change', detail: 'chaos: uncontrolled' });
        await s.say('第二句');
        const req = s.lastRequest();
        expect(req.bodyTexts.some((text) => text.includes('压缩已完成'))).toBe(true);
        expect(req.bodyTexts.some((text) => text.includes('已折叠'))).toBe(true);
        // u33：压缩前抽的「最近上下文」快照留在自查指令里 —— 旧消息正文折叠掉，只这份快照还看得见
        const digest = req.bodyTexts.filter((text) => text.includes('【系统预取的最近上下文】'));
        expect(digest).toHaveLength(1);
        expect(digest[0]).toContain('最后一条用户消息：@diy 第一句');
        expect(
            req.bodyTexts
                .filter((text) => !text.includes('【系统预取的最近上下文】'))
                .some((text) => text.includes('第一句')),
        ).toBe(false);
        expect(s.resets().at(-1)?.kind).toBe('uncontrolled-change');
        // 自动压缩结论卡带上了「为何压 / 来源模块」（u20 2026-12-19）
        const notice = s.h
            .items()
            .find(
                (item) =>
                    item.type === 'notice' &&
                    (item.data as { kind?: unknown } | undefined)?.kind === 'compact-result',
            );
        const compact = (notice?.data as { compact?: { auto?: boolean; reason?: string; source?: string } })
            ?.compact;
        expect(compact?.auto).toBe(true);
        expect(compact?.reason).toContain('chaos: uncontrolled');
        expect(compact?.source).toBe('bot-runtime');
    });

    it('未检出的前缀破坏：system 被改了、但没有任何 reset 记录（成本归因应判 bug）', async () => {
        const s = await openScenario();
        await s.say('第一句');
        const resetsBefore = s.resets().length;
        s.faults.breakNextRequest();
        await s.say('第二句');
        expect(s.lastRequest().system).toContain('# chaos: undetected-prefix-break');
        expect(s.resets().length).toBe(resetsBefore);
    });

    it('未检出的前缀破坏不被面板估算偷吃（compactEstimate / nextRequestEstimate 纯读）', async () => {
        const s = await openScenario();
        await s.say('第一句');
        s.faults.breakNextRequest();
        // 打开面板 / 刷新上下文预估：都不应消费这次 one-shot（2026-12-19 用户 report）
        (await s.h.chat.compactEstimate(BOT_A.id));
        await (await s.h.chat.nextRequestEstimate());
        (await s.h.chat.compactEstimate(BOT_A.id));
        await s.say('第二句');
        expect(s.lastRequest().system).toContain('# chaos: undetected-prefix-break');
    });

    it('system 静态段指纹变了（staticSig 失配）→ static-changed 换段 + 结算行 source=instructions', async () => {
        const s = await openScenario();
        await s.say('第一句');
        const journal = s.h.store.sessionJournal(BOT_A.id);
        const persisted = journal.loadContextState?.();
        // 落盘里有静态段指纹（12 位 sha）
        expect(persisted?.staticSig).toMatch(/^[0-9a-f]{12}$/);
        // 模拟「部署改了 OUTPUT_CONVENTIONS / toolsHint」：上次落盘的指纹是旧值
        journal.saveContextState?.({ ...persisted!, staticSig: '000000000000' });
        const restarted = await restartOf(s);
        await restarted.chat.say({ text: '@diy 重启后的第一句', author: HUMAN });
        await waitFor(async () => restarted.modelCalls.length >= 1, 8_000);
        await waitFor(async () => !restarted.chat.busy(), 8_000);
        const resets = restarted.store.sessionJournal(BOT_A.id).loadContextState?.()?.resets ?? [];
        expect(resets.at(-1)?.kind).toBe('static-changed');
        // 压缩结论卡：自动压缩 + 原因 + 来源 `instructions`
        const notice = restarted
            .items()
            .find(
                (item) =>
                    item.type === 'notice' &&
                    (item.data as { kind?: unknown } | undefined)?.kind === 'compact-result',
            );
        const compact = (notice?.data as { compact?: { auto?: boolean; reason?: string; source?: string } })
            ?.compact;
        expect(compact?.auto).toBe(true);
        expect(compact?.reason).toContain('静态段');
        expect(compact?.source).toBe('instructions');
        // 结算行：origin=auto / reason / source=instructions
        const rows = readContextCompactions(restarted.store.db, { botId: BOT_A.id });
        const last = rows.at(-1);
        expect(last).toMatchObject({ origin: 'auto', source: 'instructions' });
        expect(last?.reason).toContain('静态段');
    });

    it('切换呈现策略 = 换段（strategy-changed + known reset），内容落到新位置', async () => {
        const s = await openScenario();
        await s.say('第一句');
        s.faults.switchStrategy('help-in-system');
        await s.say('第二句');
        const req = s.lastRequest();
        expect(req.system).not.toContain('规则：改代码先开 worktree');
        expect(req.bodyTexts[0]).toContain('规则：改代码先开 worktree');
        expect(s.resets().at(-1)?.kind).toBe('strategy-changed');
        expect(req.bodyTexts.some((text) => text.includes('压缩已完成'))).toBe(true);
    });
});
