// tests/user-envelope.test.ts —— 结构化信封移植（a1 / a3 / a4 / a2）。
//
// 判据一律取在**模型真正收到的 prompt** 上（`MockLanguageModelV3` 的 `doStreamCalls[i].prompt`），
// 不是内部函数 —— 与 diy-app 那边同一把尺（`apps/diy-app/tests/core/envelope-v2.test.ts`
// 是它们的字节级 golden，本文件是 diy2 侧的等价断言）。
//
// 锁四件事：
//   a1 · 每条 user 消息都是**合法 JSON**，键序固定 vars → notify → chat
//   a3 · chat 项带 `from`（human:<名> / agent:<名>），跨房间带 `chat`
//   a4 · 机器事件（job-done / compact / 账本）走 notify，**不进 chat**
//   a2 · 变量增量真的到得了请求体（有变化才注入、没变化不注入空段）

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { userEnvelope } from '@diy-agent/context/envelope';
import type { LanguageModelV3StreamPart, LanguageModelV3StreamResult, LanguageModelV3Usage } from '@ai-sdk/provider';
import { MockLanguageModelV3 } from 'ai/test';
import { describe, expect, it } from 'vitest';

import { runAgent } from '@diy-agent/agent';
import { chatItemOf, legacyUserPartsOf, memberIdOf, promptOf, renderParts } from '@diy-agent/agent';
import { BOT_A as FIXTURE_BOT, makeChat } from './support/harness';
import type { Bot } from '@diy-agent/agent';
import { testPricing, testProviderStrategies } from './support/inject';

const usage: LanguageModelV3Usage = {
    inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 5, text: 5, reasoning: 0 },
};

const HUMAN = { id: 'human:我', name: '我', color: '#999', role: 'human' as const };
const BOT_A = { id: 'chat:1', name: 'diy', color: '#111', role: 'bot' as const };

function textReply(text: string): LanguageModelV3StreamResult {
    return {
        stream: new ReadableStream<LanguageModelV3StreamPart>({
            start(controller) {
                controller.enqueue({ type: 'stream-start', warnings: [] });
                controller.enqueue({ type: 'text-start', id: 't' });
                controller.enqueue({ type: 'text-delta', id: 't', delta: text });
                controller.enqueue({ type: 'text-end', id: 't' });
                controller.enqueue({ type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage });
                controller.close();
            },
        }),
    };
}

const bot: Bot = { id: 'chat:1', name: 'diy', color: '#111', persona: '', homeChatId: 'chat:1', modelKey: 'stub/m' };

/**
 * 一条 prompt 消息的**文本**。
 *
 * ai-sdk 把 `content: string` 归一成 `[{type:'text',text}]` parts —— 所以断言口径取
 * part 里的文本，不是 `content` 本身（`reasoning` / 文件 part 不参与）。
 */
function textOfMessage(message: unknown): string {
    const content = (message as { content?: unknown }).content;
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    return content
        .map((part) => (part as { type?: string; text?: string }) as { type?: string; text?: string })
        .filter((part) => part.type === 'text' && typeof part.text === 'string')
        .map((part) => part.text as string)
        .join('');
}

/** 该 prompt 里所有 **user** 消息的文本（按顺序） */
function userTexts(prompt: readonly unknown[]): string[] {
    return prompt
        .filter((message) => (message as { role?: string }).role === 'user')
        .map((message) => textOfMessage(message));
}

/** 跑一轮，返回模型实际收到的 prompt（system + 其余消息） */
async function promptOfRun(messages: Parameters<typeof runAgent>[0]['messages']): Promise<unknown[]> {
    const model = new MockLanguageModelV3({
        provider: 'stub',
        modelId: 'm',
        doStream: () => Promise.resolve(textReply('ok')),
    });
    for await (const _event of runAgent({
        pricing: testPricing,
        providerStrategies: testProviderStrategies,
        bot,
        modelKey: 'stub/m',
        model,
        messages,
        signal: new AbortController().signal,
    })) {
        /* 吃完 */
    }
    return model.doStreamCalls[0]!.prompt as unknown[];
}

/**
 * 把模型看到的一条 user 消息解析成对象。
 *
 * **解析成功本身就是 a1 的判据**：不是合法 JSON 就直接抛（测试变红）。
 */
function asEnvelope(content: unknown): Record<string, unknown> {
    expect(typeof content).toBe('string');
    const parsed = JSON.parse(content as string) as unknown;
    expect(parsed).toBeTypeOf('object');
    return parsed as Record<string, unknown>;
}

/** 顶层键出现顺序（紧凑 JSON：键序 = Object.keys 顺序） */
function topKeyOrder(content: string): string[] {
    return Object.keys(JSON.parse(content) as Record<string, unknown>);
}

describe('a1：每条 user 消息都是合法 JSON 信封，键序固定', () => {
    it('chat 段：人说的话能被解析，只有 chat 一个顶层键', async () => {
        const prompt = await promptOfRun([
            { role: 'user', content: promptOf({ text: '看下这个', author: HUMAN }) },
        ]);
        const [first] = userTexts(prompt);
        const parsed = asEnvelope(first);
        expect(Object.keys(parsed)).toEqual(['chat']);
        expect(topKeyOrder(first!)).toEqual(['chat']);
    });

    it('多行正文 / 特殊字符（冒号、引号、中文）也解析得回来，内容逐字一致', async () => {
        const text = '第一行：有冒号\n第二行 "带引号" 和 #井号\n\t缩进行\n';
        const out = promptOf({ text, author: HUMAN });
        const parsed = asEnvelope(out) as { chat: Array<{ from: string; text: string }> };
        expect(parsed.chat[0]!.text).toBe(text);
        expect(parsed.chat[0]!.from).toBe('human:我');
    });

    it('updates 与 chat 同时存在时，键序是 updates → notify → chat', async () => {
        // 增量（updates）由 ContextSession 单独产；这里直接钉它们的拼装顺序口径
        const out = userEnvelope({
            updates: { task: { changes: [{ path: ['vars', 'body'], set: '新版正文' }] } },
            notify: [{ kind: 'job-done', run: 'r-1', state: 'exited' }],
            chat: [{ from: 'human:我', text: '说一句' }],
        });
        expect(topKeyOrder(out)).toEqual(['updates', 'notify', 'chat']);
        const parsed = asEnvelope(out);
        expect(Object.keys(parsed)).toEqual(['updates', 'notify', 'chat']);
    });

    it('只有 notify 时不出 chat 段（不是空数组）', async () => {
        const out = promptOf({ text: '', author: HUMAN, notify: { kind: 'event', text: '账本新增 1 条' } });
        const parsed = asEnvelope(out);
        expect(Object.keys(parsed)).toEqual(['notify']);
        expect(out).not.toContain('"chat"');
    });
});

describe('a3：chat 每条带 from，跨房间带 chat', () => {
    it('人的 id / bot 的 id 分得出（human:<名> / agent:<名>）', async () => {
        expect(memberIdOf(HUMAN)).toBe('human:我');
        expect(memberIdOf(BOT_A)).toBe('agent:diy');
        // 系统来源也用 agent 词表（工作流 / 平台指令不是"人"）
        expect(memberIdOf({ id: 'workflow', name: '工作流', color: '', role: 'system' })).toBe('agent:工作流');
        // `role` 缺失（老数据 / 调用点漏写）**不能**兜成 human：把某个 bot 的话当成
        // 用户原话先去执行，比少一次署名危险得多。
        expect(memberIdOf({ id: 'x', name: '某人', color: '' } as never)).toBe('agent:某人');
    });

    it('跨房间：chat 项带 chat（看得出属于哪个房间）', async () => {
        const item = chatItemOf({
            author: BOT_A,
            text: '那边跑完了',
            origin: { chatId: 'chat:other', botId: 'bot:b', name: '别的任务' },
        });
        expect(item).toEqual({ from: 'agent:diy', text: '那边跑完了', chat: '别的任务' });
    });

    it('同房间（没有 origin）不写 chat 键', async () => {
        expect(chatItemOf({ author: HUMAN, text: '你好' })).toEqual({ from: 'human:我', text: '你好' });
    });

    it('真实请求里：chat[0].from 就是发言人（不是只有 text）', async () => {
        const prompt = await promptOfRun([
            { role: 'user', content: promptOf({ text: '帮我改一下', author: HUMAN }) },
        ]);
        const [first] = userTexts(prompt);
        const parsed = asEnvelope(first) as { chat: Array<{ from: string; text: string }> };
        expect(parsed.chat).toHaveLength(1);
        expect(parsed.chat[0]!.from).toBe('human:我');
        expect(parsed.chat[0]!.text).toBe('帮我改一下');
    });
});

describe('a4：机器事件走 notify，不混进 chat', () => {
    it('job-done：带 run / state / tail，且没有 chat 段', async () => {
        const notify = {
            kind: 'job-done',
            text: '[后台进程结束] r-1 · exited 0',
            run: 'r-1',
            state: 'exited',
            exitCode: 0,
            signal: null,
            durationMs: 83_000,
            command: 'sleep 60',
            tail: 'done\n第二行',
            truncatedBytes: 0,
        };
        const prompt = await promptOfRun([
            { role: 'user', content: promptOf({ text: '', author: HUMAN, notify }) },
        ]);
        const [first] = userTexts(prompt);
        const parsed = asEnvelope(first) as {
            notify: Array<Record<string, unknown>>;
            chat?: unknown;
        };
        expect(parsed.chat).toBeUndefined();
        expect(parsed.notify).toHaveLength(1);
        expect(parsed.notify[0]).toMatchObject({ kind: 'job-done', run: 'r-1', state: 'exited', exitCode: 0 });
        expect(parsed.notify[0]!['tail']).toBe('done\n第二行');
        // 它没有被渲染成一条「人话」：正文里没有 from，也没有 chat 段
        expect(first).not.toContain('from:');
    });

    it('compact：只有 kind + summary（工具输出用 summary 里查）', async () => {
        const out = promptOf({
            text: '',
            author: HUMAN,
            notify: { kind: 'compact', source: '/l/llm.jsonl', summary: '结论：已经修好 A' },
        });
        const parsed = asEnvelope(out) as { notify: Array<Record<string, unknown>> };
        expect(parsed.notify[0]).toMatchObject({ kind: 'compact', source: '/l/llm.jsonl' });
    });
});

describe('a2：变量增量到得了请求体（有变化才注入）', () => {
    it('takeDelta 的文本原样成为一条独立 user 消息；空串不注入', async () => {
        const deltas = [
            JSON.stringify({ vars: { task: { body: '新正文' } } }),
            '',
            JSON.stringify({ vars: { task: { body: '又改了' } } }),
        ];
        let at = 0;
        const model = new MockLanguageModelV3({
            provider: 'stub',
            modelId: 'm',
            doStream: () => Promise.resolve(textReply('ok')),
        });
        for await (const _event of runAgent({
            pricing: testPricing,
            providerStrategies: testProviderStrategies,
            bot,
            modelKey: 'stub/m',
            model,
            messages: [{ role: 'user', content: promptOf({ text: '开始', author: HUMAN }) }],
            signal: new AbortController().signal,
            takeDelta: () => deltas[Math.min(at++, deltas.length - 1)]!,
            commitDelta: () => {},
        })) {
            /* 吃完 */
        }
        const texts = userTexts(model.doStreamCalls[0]!.prompt as unknown[]);
        // 第 1 条 = 本轮输入（chat 信封），第 2 条 = 变量增量（vars 信封）
        expect(texts).toHaveLength(2);
        expect(asEnvelope(texts[1])).toEqual({ vars: { task: { body: '新正文' } } });
    });

    it('没有变化 ⇒ 不追加消息（不加空段、不砸前缀缓存）', async () => {
        const model = new MockLanguageModelV3({
            provider: 'stub',
            modelId: 'm',
            doStream: () => Promise.resolve(textReply('ok')),
        });
        for await (const _event of runAgent({
            pricing: testPricing,
            providerStrategies: testProviderStrategies,
            bot,
            modelKey: 'stub/m',
            model,
            messages: [{ role: 'user', content: promptOf({ text: '开始', author: HUMAN }) }],
            signal: new AbortController().signal,
            takeDelta: () => '',
            commitDelta: () => {},
        })) {
            /* 吃完 */
        }
        const prompt = model.doStreamCalls[0]!.prompt as Array<{ role: string }>;
        // 只有 system + 那一条 user
        expect(prompt).toHaveLength(2);
    });
});

describe('a2：改一条能被 provider 投影出来的值，下一个 step 的请求体带得出来', () => {
    it('任务模块改写 ⇒ user 消息里出现该 path 的新值；没变化则不注入', async () => {
        const { createChatContext } = await import('../src/system-context');
        const { mkdtempSync, writeFileSync } = await import('node:fs');
        const { tmpdir } = await import('node:os');
        const { join } = await import('node:path');

        const repo = mkdtempSync(join(tmpdir(), 'env-delta-'));
        writeFileSync(join(repo, 'AGENTS.md'), '仓库规则');
        const spec = {
            id: 'task:t-1',
            type: 'task',
            data: { title: '任务一', status: 'open', module: '第一版模块' } as Record<string, unknown>,
        };
        const ctx = createChatContext({ spec, cwd: repo, skillsRoot: join(repo, '__no_skills__') });
        ctx.open();
        ctx.step(); // 首步（无变化，基准=system 全量）
        ctx.commit();

        // 改一条 provider 真的会投影出来的值（任务模块随文件/库里那份变）
        spec.data['module'] = '第二版模块';
        const step = ctx.step();

        // 拿它当 takeDelta 喂进真实 run —— 请求体里必须出现该 path 的新值
        const model = new MockLanguageModelV3({
            provider: 'stub',
            modelId: 'm',
            doStream: () => Promise.resolve(textReply('ok')),
        });
        for await (const _event of runAgent({
            pricing: testPricing,
            providerStrategies: testProviderStrategies,
            bot,
            modelKey: 'stub/m',
            model,
            messages: [{ role: 'user', content: promptOf({ text: '继续', author: HUMAN }) }],
            signal: new AbortController().signal,
            takeDelta: () => step.user,
            commitDelta: () => {},
        })) {
            /* 吃完 */
        }
        const texts = userTexts(model.doStreamCalls[0]!.prompt as unknown[]);
        const delta = texts.find((text) => text.includes('第二版模块'));
        expect(delta).toBeDefined();
        const parsed = asEnvelope(delta!) as { updates?: Record<string, unknown> };
        expect(parsed.updates?.['task']).toEqual({
            changes: [{ path: ['vars', 'module'], set: '第二版模块' }],
        });
        // 新值就位，旧值不再以「当前值」的形态出现（同一段里不该同时有两个模块）
        expect(delta).not.toContain('第一版模块');

        // 再走一步、什么都不改 ⇒ 空串（调用方不注入；a2 的「不该出现时不注入空段」）
        ctx.commit();
        expect(ctx.step().user).toBe('');
    });
});

describe('老条目（信封之前）读时升级成信封（u222 c1）', () => {
    /*
     * `~/.diy2/sessions` 实测：69 个文件 / 20956 条条目里 20690 条没有 `envelope`
     *（其中 996 条 `role: user`）。这里钉的是**载入时**那条升级规则本身：
     * 折叠标记与错误串归 notify，其余归 chat 且 `from` 诚实写 `system:legacy`
     *（当年没存发言人，猜成人类说的比裸文本更误导）。
     */
    it('折叠标记 → notify: compact', async () => {
        const parts = legacyUserPartsOf('[更早的 2079 条消息已折叠]');
        expect(parts.notify?.[0]?.kind).toBe('compact');
        expect(parts.chat).toBeUndefined();
        // 必须仍是合法 JSON（模型侧真的会 parse 一次）
        expect(JSON.parse(renderParts(parts))).toMatchObject({ notify: [{ kind: 'compact' }] });
    });

    it('直接贴上去的错误串 → notify: event（不混进 chat）', async () => {
        const parts = legacyUserPartsOf('type: AI_APICallError\nmessage: Upstream request failed');
        expect(parts.notify?.[0]?.kind).toBe('event');
        expect(parts.chat).toBeUndefined();
    });

    it('普通正文 → chat，且 from 是 system:legacy（不猜成人类）', async () => {
        const parts = legacyUserPartsOf('把导出修一下');
        expect(parts.chat).toEqual([{ from: 'system:legacy', text: '把导出修一下' }]);
        expect(parts.notify).toBeUndefined();
        expect(JSON.parse(renderParts(parts))).toMatchObject({ chat: [{ from: 'system:legacy', text: '把导出修一下' }] });
    });

    it('载入时真的升级：老条目进 transcript 后是信封（不是裸文本）', async () => {
        /*
         * 端到端：往 journal 里写一条「信封之前」的 user 消息（`message` 裸文本、无 `envelope`），
         * 重建房间后再看这个 bot 的上下文 —— 它必须是信封。
         */
        const h = await makeChat({ reply: () => '好' });
        // 2026-12-16（#11）：bot id 不再是 chat id —— 用夹具 bot 的真 id（不是本文件的 BOT_A 纯函数夹具）
        h.store.sessionJournal(FIXTURE_BOT.id).commit({
            turn: 1,
            collapsed: 0,
            entries: [
                { message: { role: 'user', content: '把导出修一下' }, origin: 'public', seq: 1, chat: h.spec.id },
            ],
            logSeqs: {},
        });
        const restarted = await h.rebuild();
        const context = restarted.chat.contextOf(FIXTURE_BOT.id) ?? [];
        const text = JSON.stringify(context);
        expect(text).toContain('system:legacy');
        expect(text).toContain('把导出修一下');
        // 升级后的那份仍是合法 JSON（模型真的会 parse 一次）
        const legacy = context.find((message) => JSON.stringify(message).includes('把导出修一下'));
        const content = legacy === undefined ? '' : String((legacy as { content?: unknown }).content ?? '');
        expect(JSON.parse(content)).toMatchObject({ chat: [{ from: 'system:legacy' }] });
    });

    it('verbatim 的 user 消息（vars 增量块）载入时不套信封，原字节不动', async () => {
        const h = await makeChat({ reply: () => '好' });
        const delta = 'vars:\n  docs.zz-vars.md: v2';
        h.store.sessionJournal(FIXTURE_BOT.id).commit({
            turn: 1,
            collapsed: 0,
            entries: [{ message: { role: 'user', content: delta }, origin: 'self', turn: 1, verbatim: true }],
            logSeqs: {},
        });
        const restarted = await h.rebuild();
        const context = restarted.chat.contextOf(FIXTURE_BOT.id) ?? [];
        const deltaEntry = context.find((message) => JSON.stringify(message).includes('zz-vars.md'));
        expect(deltaEntry === undefined ? '' : String((deltaEntry as { content?: unknown }).content ?? '')).toBe(delta);
        expect(JSON.stringify(context)).not.toContain('system:legacy');
    });

    it('content 已是信封的条目（压缩说明 note / steering 用户消息）载入时不再套 system:legacy，字节不变', async () => {
        // 2026-12-19 真 bug：applyCollapsedNote / onStepTranscript 写出的条目没落 envelope，
        // 重启后 legacy 升级把已是信封的 content 又包一层 chat: from system:legacy → 前缀断裂。
        const h = await makeChat({ reply: () => '好' });
        const noteContent = 'notify:\n  - kind: compact\n    summary: 已折叠 3 条'; 
        const steerContent = 'chat:\n  - from: human:我\n    text: 未验收的不要合main';
        h.store.sessionJournal(FIXTURE_BOT.id).commit({
            turn: 1,
            collapsed: 3,
            entries: [
                { message: { role: 'user', content: noteContent }, origin: 'note', summary: '已折叠 3 条' },
                { message: { role: 'user', content: steerContent }, origin: 'self' },
            ],
            logSeqs: {},
        });
        const restarted = await h.rebuild();
        const context = restarted.chat.contextOf(FIXTURE_BOT.id) ?? [];
        const texts = context.map((message) => {
            const content = (message as { content?: unknown }).content;
            return typeof content === 'string' ? content : '';
        });
        expect(texts).toContain(noteContent);
        expect(texts).toContain(steerContent);
        expect(JSON.stringify(context)).not.toContain('system:legacy');
    });

    it('透传（isEnvelopeText 命中）→ 记一条 known-reset legacy-unwrap，且不重复；裸文本升级不记', async () => {
        /*
         * #141 / #137：修复把包错的 legacy 信封还原回原字节，相对上次请求是一次已发现换段
         * → known-reset `legacy-unwrap`（不是 self bug）。不 reset ContextSession，只记记录；
         * 每次 load 只记一次（resets 里已有 detail='legacy-unwrap' 就不重复加）。
         */
        const cwd = mkdtempSync(join(tmpdir(), 'legacy-unwrap-'));
        const h = await makeChat({ reply: () => '好', cwd });
        const noteContent = 'notify:\n  - kind: compact\n    summary: 已折叠 3 条';
        h.store.sessionJournal(FIXTURE_BOT.id).commit({
            turn: 1,
            collapsed: 3,
            entries: [{ message: { role: 'user', content: noteContent }, origin: 'note', summary: '已折叠 3 条' }],
            logSeqs: {},
        });
        const restarted = await h.rebuild();
        const resets1 = restarted.store.sessionJournal(FIXTURE_BOT.id).loadContextState?.()?.resets ?? [];
        expect(resets1.filter((r) => r.detail === 'legacy-unwrap')).toHaveLength(1);
        expect(resets1.at(-1)?.kind).toBe('reset');
        // 再重建一次（同一个 store）：不重复加
        const again = await restarted.rebuild();
        const resets2 = again.store.sessionJournal(FIXTURE_BOT.id).loadContextState?.()?.resets ?? [];
        expect(resets2.filter((r) => r.detail === 'legacy-unwrap')).toHaveLength(1);

        // 裸文本（legacy 升级真的包了一层）→ 不是「透传还原」，不该记 legacy-unwrap
        const h2 = await makeChat({ reply: () => '好', cwd });
        h2.store.sessionJournal(FIXTURE_BOT.id).commit({
            turn: 1,
            collapsed: 0,
            entries: [{ message: { role: 'user', content: '把导出修一下' }, origin: 'public', seq: 1, chat: h2.spec.id }],
            logSeqs: {},
        });
        const r2 = await h2.rebuild();
        const resets3 = r2.store.sessionJournal(FIXTURE_BOT.id).loadContextState?.()?.resets ?? [];
        expect(resets3.filter((r) => r.detail === 'legacy-unwrap')).toHaveLength(0);
    });
});

describe('u93 统一引用 refs 进信封', () => {
    it('chat[].refs 原样进信封 JSON；没给 refs 的省略该键（不写空数组）', () => {
        const refs = [
            {
                type: 'requirement' as const,
                id: 'u-1',
                label: '#R3 统一引用',
                number: 3,
                requirement: '统一引用',
                status: 'open',
            },
        ];
        const text = promptOf({ text: '看 [#R3 统一引用](ref:requirement:u-1)', author: HUMAN, refs });
        const parsed = JSON.parse(text) as { chat: Array<{ refs?: unknown[] }> };
        expect(parsed.chat[0]?.refs).toEqual(refs);
        const plain = promptOf({ text: '没引用', author: HUMAN });
        expect((JSON.parse(plain) as { chat: Array<Record<string, unknown>> }).chat[0]?.refs).toBeUndefined();
    });
});
