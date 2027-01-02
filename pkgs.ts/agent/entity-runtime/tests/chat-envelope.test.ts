// tests/chat-envelope.test.ts —— 房间这一层投出去的 user 消息是什么（a1 / a3 / a4 的端到端判据）。
//
// 与 `user-envelope.test.ts` 的分工：那边钉「信封构造器」本身，这边钉**所有投递路径**——
// 人说话、别人的结论、账本/日志事件、作业收口、跨房间消息、重启回投 ——
// 每一条都必须以合法 YAML 进模型，且分得出 who / 什么事件。
//
// 断言口径 = `RunOptions.messages`（房间交给 run 的那份上下文），也就是 agent 层
// 原样送进 streamText 的东西。不碰真模型。

// ⚠️ 多 bot 用例已退役（2026-12-13，u269 批 1）：一房一 bot（u246）之后「一房多 bot / 开会」
// 这个前提不存在 —— `BotRuntime.members()` 现在恒为单元素。这些 `it.skip` 留着当**行为参考**，
// 等真做会议（多 bot 群聊）时按 `Bot` 的多实例编排重建；别直接删了当没发生过。

import type { AttachmentRef } from '@diy-agent/attachment/types';
import type { JobDoneEvent } from '@diy-agent/jobs/node';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { MockLanguageModelV3 } from 'ai/test';
import { load } from 'js-yaml';
import { describe, expect, it } from 'vitest';

import type { RunOptions } from '@diy-agent/agent';
import { BOT_A, BOT_B, HUMAN, makeChat, sleep, waitFor, type Harness } from './support/harness';

/** 每次 run 收到的上下文（按轮次追加） */
function captureRuns(h: Harness): RunOptions['messages'][] {
    return h.seen;
}

/** 一条 prompt 消息的文本（ai-sdk 把 string content 归一成 text part） */
function textOf(message: { content: unknown }): string {
    if (typeof message.content === 'string') return message.content;
    if (!Array.isArray(message.content)) return '';
    return (message.content as Array<{ type?: string; text?: string }>)
        .filter((part) => part.type === 'text' && typeof part.text === 'string')
        .map((part) => part.text as string)
        .join('');
}

/** prompt 里所有 user 文本 */
function userTexts(messages: RunOptions['messages']): string[] {
    return messages.filter((message) => message.role === 'user').map((message) => textOf(message));
}

/** 解析成对象 —— 解析失败即 a1 失败（抛错 = 测试红） */
function asEnvelope(text: string): Record<string, unknown> {
    const parsed = load(text);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error(`不是 YAML 映射（a1 失败）：\n${text}`);
    }
    return parsed as Record<string, unknown>;
}

/** 顶层键顺序 */
function topKeys(text: string): string[] {
    return text
        .split('\n')
        .map((line) => /^([A-Za-z][A-Za-z0-9_]*):(?:\s|$)/.exec(line)?.[1])
        .filter((key): key is string => key !== undefined);
}

describe('a1/a3：房间投出去的每条 user 消息都是合法 YAML 且带 from', () => {
    it.skip('，from 分别是 human:我 / agent:<名>', async () => {
        const h = await makeChat({ reply: () => 'notes 的结论正文' });
        await h.chat.say({ text: '@notes 看下这个设计', author: HUMAN });
        // B 被叫醒那一轮看到的是「人说的那句话」
        const bRuns = captureRuns(h).filter((_m, index) => h.runs[index] === BOT_B.name);
        expect(bRuns.length).toBeGreaterThan(0);
        const userText = userTexts(bRuns[0]!);
        expect(userText.length).toBeGreaterThan(0);
        for (const text of userText) {
            expect(topKeys(text)).toEqual(['chat']);
            const parsed = asEnvelope(text) as { chat: Array<{ from: string; text: string }> };
            expect(parsed.chat.every((item) => typeof item.from === 'string' && item.from !== '')).toBe(true);
        }
        const first = asEnvelope(userText[0]!) as { chat: Array<{ from: string; text: string }> };
        expect(first.chat[0]!.from).toBe('human:我');
        expect(first.chat[0]!.text).toBe('@notes 看下这个设计');
    });

    it.skip('，from = agent:diy（不是正文前缀）', async () => {
        const h = await makeChat({ reply: (bot) => `${bot.name} 的结论` });
        await h.chat.say({ text: '你先说', author: HUMAN });
        await waitFor(async () => !h.chat.busy());

        // 再让 B 跑一轮，看它的上下文里 A 的结论长什么样
        await h.chat.say({ text: '@notes 你怎么看', author: HUMAN });
        const bRuns = captureRuns(h).filter((_m, index) => h.runs[index] === BOT_B.name);
        const last = userTexts(bRuns.at(-1)!);
        const conclusion = last.map((text) => asEnvelope(text)).find((parsed) =>
            JSON.stringify(parsed).includes('diy 的结论'),
        ) as { chat: Array<{ from: string; text: string }> } | undefined;
        expect(conclusion).toBeDefined();
        expect(conclusion!.chat[0]!.from).toBe('agent:diy');
        expect(conclusion!.chat[0]!.text).toBe('diy 的结论');
        // 不是旧形态（方括号前缀当正文）
        expect(JSON.stringify(conclusion)).not.toContain('[diy 的结论]');
    });
});

describe('a4：机器事件进 notify，不进 chat', () => {
    it('账本 / 日志事件（sayEvent）：模型看到 notify 段，没有 chat', async () => {
        const h = await makeChat();
        await h.chat.sayEvent({ text: '账本新增：把 X 做完', kind: 'workItems' });
        // 事件是 quiet 的：不叫醒任何人，但会进上下文（ingest）
        await waitFor(async () => !h.chat.busy());
        const context = h.chat.contextOf(BOT_A.id) ?? [];
        const event = userTexts(context as RunOptions['messages'])
            .map((text) => ({ text, parsed: asEnvelope(text) }))
            .find((item) => JSON.stringify(item.parsed).includes('账本新增'));
        expect(event).toBeDefined();
        expect(Object.keys(event!.parsed)).toEqual(['notify']);
        expect(event!.parsed).not.toHaveProperty('chat');
        expect((event!.parsed as { notify: Array<Record<string, unknown>> }).notify[0]).toMatchObject({
            kind: 'workItems',
            text: '账本新增：把 X 做完',
        });
    });

    it('作业收口（job-done）：请求体里是 notify 段，带 run / state / tail，且不是一条「人话」', async () => {
        const h = await makeChat();
        const event = {
            taskUri: `${h.chat.id}#${BOT_A.id}`,
            text: 'sha.sh check 结束（退出码 0）',
            notify: {
                kind: 'job-done',
                text: '[后台进程结束] run-1 · exited 0',
                run: 'run-1',
                state: 'exited',
                exitCode: 0,
                signal: null,
                durationMs: 12_000,
                command: 'sha.sh check',
                tail: 'all green',
            },
            run: { id: 'run-1' },
        } as unknown as JobDoneEvent;

        expect((await h.chat.notifyJobDone({ chatId: h.chat.id, botId: BOT_A.id }, event))).toBe(true);
        await waitFor(async () => h.runs.length > 0);

        const run = captureRuns(h).at(-1)!;
        const job = userTexts(run)
            .map((text) => ({ text, parsed: asEnvelope(text) }))
            .find((item) => JSON.stringify(item.parsed).includes('job-done')) as
            | { text: string; parsed: Record<string, unknown> }
            | undefined;
        expect(job).toBeDefined();
        expect(Object.keys(job!.parsed)).toEqual(['notify']);
        const notify = (job!.parsed as { notify: Array<Record<string, unknown>> }).notify;
        expect(notify[0]).toMatchObject({ kind: 'job-done', run: 'run-1', state: 'exited', exitCode: 0 });
        expect(notify[0]!['tail']).toBe('all green');
        // 没有被渲染成一条「人话」：整份里没有 chat 段，也没有 from
        expect(job!.text).not.toContain('chat:');
        expect(job!.text).not.toContain('from:');
    });

    it('压缩自查指令：notify.kind = compact（不是一条 user 人话）', async () => {
        const h = await makeChat();
        // 默认 = 找回记忆：压完发自查指令、叫醒 bot（Work #348：与自动同一份文案）
        await h.chat.say({ text: '第零轮', author: HUMAN });
        await h.chat.say({ text: '第一轮', author: HUMAN });
        const runsBefore = h.runs.length;
        await (await h.chat.compact(BOT_A.id, { keepTurns: 0 }));
        await waitFor(async () => h.runs.length > runsBefore);
        const run = captureRuns(h).at(-1)!;
        const compact = userTexts(run)
            .map((text) => ({ text, parsed: asEnvelope(text) }))
            .find((item) => JSON.stringify(item.parsed).includes('compact'));
        expect(compact).toBeDefined();
        expect(Object.keys(compact!.parsed)).toEqual(['notify']);
        expect((compact!.parsed as { notify: Array<Record<string, unknown>> }).notify[0]!['kind']).toBe('compact');
        expect(compact!.text).not.toContain('chat:');
    });
});

describe('a3：跨房间消息看得出属于哪个房间', () => {
    it('say(origin) → chat 项带 chat', async () => {
        const h = await makeChat();
        await h.chat.say({
            text: '那边跑完了，你接着看',
            author: { id: BOT_B.id, name: BOT_B.name, color: BOT_B.color, role: 'bot' },
            origin: { chatId: 'chat:other', botId: BOT_B.id, name: '别的任务' },
        });
        const run = captureRuns(h).at(-1)!;
        const item = userTexts(run)
            .map((text) => asEnvelope(text))
            .map((parsed) => (parsed as { chat?: Array<Record<string, unknown>> }).chat?.[0])
            .find((chat) => chat?.['text'] === '那边跑完了，你接着看');
        expect(item).toMatchObject({ from: `agent:${BOT_B.name}`, chat: '别的任务' });
    });
});

describe('a1：重启回投（recover）也走信封', () => {
    it('崩溃后重投的那条同样是合法 chat 信封，且 from 还是原来那个人', async () => {
        const h = await makeChat({ hang: true });
        // 发一条、让它在跑（hang 住），然后模拟崩溃：直接丢掉这个 BotRuntime，
        // 用同一个 store 重新装配（投递还停在 pending/working）
        void h.chat.say({ text: '崩溃前的一句话', author: HUMAN });
        await waitFor(async () => h.runs.length > 0);
        await sleep(5);

        const revived = await makeChat({ store: h.store, spec: h.spec, reply: () => '恢复后回复' });
        await (await revived.chat.recover());
        await waitFor(async () => revived.runs.length > 0, 3000);

        const run = captureRuns(revived).at(-1)!;
        const texts = userTexts(run).filter((text) => text.includes('崩溃前的一句话'));
        expect(texts.length).toBeGreaterThan(0);
        const parsed = asEnvelope(texts[0]!) as { chat: Array<{ from: string; text: string }> };
        expect(parsed.chat[0]!.from).toBe('human:我');
    });
});

/**
 * 回归（评审打回的两条）：信封的结构必须**存在条目上**，不能只活在首投的参数里。
 *
 * 两条都是「另外两条投递路径」—— 非收件人 ingest、重启后重投。
 * 首投那条一直是对的，所以只在首投上断言会让缺陷全绿。
 */
describe('a1/a3 回归：非收件人 ingest / 崩溃重投 也要是合法信封、也带得出 from 与 chat', () => {
    const SHOT: AttachmentRef = {
        type: 'linked',
        id: 'ref-0123456789ab',
        path: '/Users/me/shot.png',
        kind: 'image',
        mime: 'image/png',
        bytes: 2048,
        displayName: 'shot.png',
        source: 'path',
        createdAt: 1_764_120_000_000,
    };

    it('a1：带附件的消息被**非收件人** ingest 时，附件说明并进 chat 正文（不是接在 YAML 后面）', async () => {
        const h = await makeChat({ reply: () => 'ok', hasVision: () => true });
        // 只 @notes（B 是收件人走直投），diy（A）是非收件人 → 只能走 ingest
        await h.chat.say({ text: '@notes 看这张图', author: HUMAN, attachments: [SHOT] });
        await waitFor(async () => h.runs.length > 0);

        // 再叫醒 A 跑一轮：它这一轮的请求体里就会出现那条 ingest 进来的消息
        // （`contextOf` 拿到的是未展开附件的原始 message，口径不对 —— 要看真请求）
        await h.chat.say({ text: '@diy 你接着说', author: HUMAN });
        await waitFor(async () => h.runs.includes(BOT_A.name));

        const aRun = captureRuns(h).filter((_m, index) => h.runs[index] === BOT_A.name).at(-1)!;
        const ingested = userTexts(aRun).filter((text) => text.includes('看这张图'));
        expect(ingested.length).toBeGreaterThan(0);
        for (const text of ingested) {
            // 整份必须仍是合法 YAML（附件说明若接在外面，这里就抛）
            const parsed = asEnvelope(text) as { chat: Array<{ from: string; text: string }> };
            expect(Object.keys(parsed)).toEqual(['chat']);
            expect(parsed.chat[0]!.from).toBe('human:我');
            // 附件说明在正文里（在 chat 项的 text 内），所以照样能读回原文
            expect(parsed.chat[0]!.text).toContain('看这张图');
            expect(parsed.chat[0]!.text).toContain('shot.png');
        }
    });

    it.skip('，chat 项仍带 chat', async () => {
        const h = await makeChat({ reply: () => 'ok' });
        // 只投给 A；B 不是收件人 → 走 ingest
        await h.chat.say({
            text: '那边跑完了',
            author: { id: BOT_B.id, name: BOT_B.name, color: BOT_B.color, role: 'bot' },
            origin: { chatId: 'chat:other', botId: BOT_B.id, name: '别的任务' },
            recipients: [BOT_A.id],
        });
        await waitFor(async () => h.runs.length > 0);

        const bContext = (h.chat.contextOf(BOT_B.id) ?? []) as RunOptions['messages'];
        const ingested = userTexts(bContext)
            .map((text) => asEnvelope(text))
            .map((parsed) => (parsed as { chat?: Array<Record<string, unknown>> }).chat?.[0])
            .find((chat) => chat?.['text'] === '那边跑完了');
        expect(ingested).toMatchObject({ from: `agent:${BOT_B.name}`, chat: '别的任务' });
    });

    it('a3：跨房间消息**崩溃重投**时，chat 项仍带 chat（不是只有首投有）', async () => {
        const h = await makeChat({ hang: true });
        void h.chat.say({
            text: '那边跑完了',
            author: { id: BOT_B.id, name: BOT_B.name, color: BOT_B.color, role: 'bot' },
            origin: { chatId: 'chat:other', botId: BOT_B.id, name: '别的任务' },
            recipients: [BOT_A.id],
        });
        await waitFor(async () => h.runs.length > 0);
        await sleep(5);

        const revived = await makeChat({
            store: h.store,
            spec: h.spec,
            reply: () => '恢复后回复',
        });
        await (await revived.chat.recover());
        await waitFor(async () => revived.runs.length > 0, 3000);

        const run = captureRuns(revived).at(-1)!;
        const chat = userTexts(run)
            .map((text) => asEnvelope(text))
            .map((parsed) => (parsed as { chat?: Array<Record<string, unknown>> }).chat?.[0])
            .find((item) => item?.['text'] === '那边跑完了');
        expect(chat).toMatchObject({ from: `agent:${BOT_B.name}`, chat: '别的任务' });
    });
});

/**
 * 观测点校正（用户指正）：上面那些用例的判据取在 `RunOptions.messages` —— 那是
 * **session 交给 agent 的东西**，还没经过 system / 工具提示 / 变量增量 / ai-sdk 归一。
 * 真正「模型收到的请求」在 `doStreamCalls[i].prompt`。
 *
 * 这一组让真 `runAgent` 跑完 `streamText`，只把 model 换成 mock（零真实网络），
 * 断言点 = 拼好的那份 prompt。带附件 / 跨房间两条缺陷路径都在这里再验一遍。
 */
describe('a1/a3 最外层：判据取在拼好的请求（mock model，不发真实请求）', () => {
    const SHOT: AttachmentRef = {
        type: 'linked',
        id: 'ref-shot',
        path: '/Users/me/shot.png',
        kind: 'image',
        mime: 'image/png',
        bytes: 2048,
        displayName: 'shot.png',
        source: 'path',
        createdAt: 1_764_120_000_000,
    };

    /** 从 mock 的某次调用里取出所有 user 消息文本 */
    function promptUserTexts(call: MockLanguageModelV3): string[] {
        const prompt = call.doStreamCalls[0]!.prompt as Array<{ role: string; content: unknown }>;
        return prompt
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
    }

    it('带附件被非收件人 ingest：**拼好的请求**里那条仍是合法 YAML（附件说明在 chat 正文内）', async () => {
        const h = await makeChat({ realAgent: true, hasVision: () => true, attachmentPath: (ref) => ref.type === 'linked' ? ref.path : undefined });
        // 只 @notes → diy 走 ingest；然后叫醒 diy，让它那一轮的真请求带上这条
        await h.chat.say({ text: '@notes 看这张图', author: HUMAN, attachments: [SHOT] });
        await waitFor(async () => h.runs.length > 0, 5000);
        await waitFor(async () => !h.chat.busy(), 5000);
        await h.chat.say({ text: '@diy 你接着说', author: HUMAN });
        await waitFor(async () => h.modelCalls.length >= 2, 5000);

        // diy 那次真实调用
        const diyIndex = h.runs.lastIndexOf(BOT_A.name);
        const call = h.modelCalls[diyIndex]!;
        const texts = promptUserTexts(call).filter((text) => text.includes('看这张图'));
        expect(texts.length).toBeGreaterThan(0);
        for (const text of texts) {
            const parsed = asEnvelope(text) as { chat: Array<{ from: string; text: string }> };
            expect(Object.keys(parsed)).toEqual(['chat']);
            expect(parsed.chat[0]!.from).toBe('human:我');
            // 附件说明确实进到了 chat 项的正文里（不是接在 YAML 后面）
            expect(parsed.chat[0]!.text).toContain('看这张图');
            expect(parsed.chat[0]!.text).toContain('shot.png');
        }
    });

    it('跨房间 + 非收件人：**拼好的请求**里 chat 项仍带 chat', async () => {
        const h = await makeChat({ realAgent: true });
        await h.chat.say({
            text: '那边跑完了',
            author: { id: BOT_B.id, name: BOT_B.name, color: BOT_B.color, role: 'bot' },
            origin: { chatId: 'chat:other', botId: BOT_B.id, name: '别的任务' },
            recipients: [BOT_A.id],
        });
        await waitFor(async () => h.modelCalls.length > 0, 5000);
        // A 的真请求里那条跨房消息
        const call = h.modelCalls[0]!;
        const chat = promptUserTexts(call)
            .map((text) => asEnvelope(text))
            .map((parsed) => (parsed as { chat?: Array<Record<string, unknown>> }).chat?.[0])
            .find((item) => item?.['text'] === '那边跑完了');
        expect(chat).toMatchObject({ from: `agent:${BOT_B.name}`, chat: '别的任务' });
    });

    it('a4 最外层：job-done 在**拼好的请求**里是 notify 段，无 chat', async () => {
        const h = await makeChat({ realAgent: true });
        const event = {
            taskUri: `${h.chat.id}#${BOT_A.id}`,
            text: 'sha.sh check 结束',
            notify: {
                kind: 'job-done',
                text: '[后台进程结束] run-1 · exited 0',
                run: 'run-1',
                state: 'exited',
                exitCode: 0,
                signal: null,
                durationMs: 1000,
                command: 'sha.sh check',
                tail: 'all green',
            },
            run: { id: 'run-1' },
        } as unknown as JobDoneEvent;
        expect((await h.chat.notifyJobDone({ chatId: h.chat.id, botId: BOT_A.id }, event))).toBe(true);
        await waitFor(async () => h.modelCalls.length > 0, 5000);

        const texts = promptUserTexts(h.modelCalls[0]!).filter((text) => text.includes('job-done'));
        expect(texts.length).toBeGreaterThan(0);
        const parsed = asEnvelope(texts[0]!) as { notify: Array<Record<string, unknown>>; chat?: unknown };
        expect(parsed.chat).toBeUndefined();
        expect(parsed.notify[0]).toMatchObject({ kind: 'job-done', run: 'run-1', state: 'exited' });
        expect(parsed.notify[0]!['tail']).toBe('all green');
    });

    it('a2 最外层：改库里的值后，**拼好的请求**里出现该 path 的新值（没变化则不注入）', async () => {
        // 真任务房 + 真 cwd：只有这样 `takeDelta` 才接得上（房间对 task 才建 ContextSession）
        const repo = mkdtempSync(join(tmpdir(), 'env-chat-'));
        writeFileSync(join(repo, 'AGENTS.md'), '仓库规则');
        const spec = {
            id: 'task:t-env',
            type: 'task' as const,
            data: {
                title: '信封验证',
                status: 'open',
                // 039 起任务必须有归属：缺 projectId 会在 saveChat 里直接抛
                projectId: 'proj:test',
                module: '第一版模块',
            } as Record<string, unknown>,
            botId: BOT_A.id,
        };
        const h = await makeChat({
            realAgent: true,
            cwd: repo,
            spec: spec as never,
        } as never);

        // 第一轮：system 里已是全量，首个 step 不该注入增量
        await h.chat.say({ text: '开始', author: HUMAN });
        await waitFor(async () => h.modelCalls.length > 0, 5000);
        await waitFor(async () => !h.chat.busy(), 5000);

        // 改库里的值（任务模块）→ 下一轮该 step 的请求体里要有 vars.task.module 新值
        (await h.chat.update({ data: { module: '第二版模块' } }));
        await h.chat.say({ text: '继续', author: HUMAN });
        await waitFor(async () => h.modelCalls.length >= 2, 5000);

        const texts = promptUserTexts(h.modelCalls.at(-1)!);
        const delta = texts.find((text) => text.includes('第二版模块'));
        expect(delta).toBeDefined();
        const parsed = asEnvelope(delta!) as { updates?: Record<string, unknown> };
        expect(parsed.updates?.['task']).toEqual({
            changes: [{ path: ['vars', 'module'], set: '第二版模块' }],
        });
        expect(delta).not.toContain('第一版模块');
    });

});
