// migrate-bot.test.ts —— 迁移阶段的临时内存 bot（#73 · 批 4 / u3）。
//
// 用户 2026-12-14 定的口径：它不是恢复产品入口，而是「Bot 组件在迁移阶段的一次使用」——
// 主程序还没起来（迁移态）时，靠一个内存 bot 撑着：能问、能查、能决定。
//
// 这里钉三条会踩坑的判据：
//   ① **不开 sqlite**：dbPath 指到一个不存在的文件，聊完它仍然不存在 —— 「只依赖模型配置」是真的；
//   ② **工具由宿主注入**：查（migrate_state）/ 决定（migrate_start）都真的跑在宿主闭包上；
//   ③ **对话全在内存**：同一进程里历史续得上（第二句发给模型的消息带着第一轮）；
//      失败不 pollute 历史（回滚到这一句之前）。

import { createServer } from 'node:http';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { LanguageModelV3StreamPart, LanguageModelV3StreamResult, LanguageModelV3Usage } from '@ai-sdk/provider';
import { tool } from 'ai';
import { MockLanguageModelV3 } from 'ai/test';
import { load } from 'js-yaml';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import type { DiyConfig } from '@diy-agent/diy-runtime';
import { createMigrateBot, migrateBotAvailability } from '../src/migrate-bot';
import { builtinModelPricing } from '@diy-agent/llm-provider/cost';
import { builtinProviderStrategies } from '@diy-agent/llm-provider/strategies';
import { createMigrateModeApp, type MigrationProbe } from '../src/migrate-mode';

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

function textReply(text: string): LanguageModelV3StreamResult {
    return stream([
        { type: 'stream-start', warnings: [] },
        { type: 'text-start', id: 't' },
        { type: 'text-delta', id: 't', delta: text },
        { type: 'text-end', id: 't' },
        { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage },
    ]);
}

function toolCallReply(toolName: string, input: Record<string, unknown> = {}): LanguageModelV3StreamResult {
    return stream([
        { type: 'stream-start', warnings: [] },
        { type: 'tool-input-start', id: 'c1', toolName },
        { type: 'tool-input-delta', id: 'c1', delta: JSON.stringify(input) },
        { type: 'tool-input-end', id: 'c1' },
        { type: 'tool-call', toolCallId: 'c1', toolName, input: JSON.stringify(input) },
        { type: 'finish', finishReason: { unified: 'tool-calls', raw: 'tool_calls' }, usage },
    ]);
}

/** 问答式 mock：第 n 次调用按顺序回 replies[n] */
function scriptedModel(replies: Array<() => LanguageModelV3StreamResult>): MockLanguageModelV3 {
    let index = 0;
    return new MockLanguageModelV3({
        provider: 'stub',
        modelId: 'm',
        doStream: () => {
            const reply = replies[Math.min(index, replies.length - 1)]!;
            index += 1;
            return Promise.resolve(reply());
        },
    });
}

const dirs: string[] = [];
afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'diy-migrate-bot-'));
    dirs.push(dir);
    return dir;
}

describe('createMigrateBot：内存 bot（不碰库）', () => {
    it('人说的话包成合法信封（from human:我）；History 续得上；agent_turns 给界面回放', async () => {
        const model = scriptedModel([() => textReply('这是本次要迁的 2 项'), () => textReply('刚查过，还没开始')]);
        const bot = createMigrateBot({
            pricing: builtinModelPricing(),
            providerStrategies: builtinProviderStrategies(),
            model,
            context: () => '当前迁移态上下文',
        });

        const first = await bot.say('这次要迁什么？', new AbortController().signal);
        expect(first.failed).toBeUndefined();
        expect(first.text).toBe('这是本次要迁的 2 项');

        const firstPrompt = model.doStreamCalls[0]!.prompt as Array<{ role: string; content: unknown }>;
        const system = firstPrompt.find((message) => message.role === 'system');
        expect(textOf(system?.content)).toContain('当前迁移态上下文');
        const user = firstPrompt.find((message) => message.role === 'user');
        const envelope = load(textOf(user?.content)) as { chat?: Array<{ from: string; text: string }> };
        expect(envelope.chat).toEqual([{ from: 'human:我', text: '这次要迁什么？' }]);

        const second = await bot.say('现在开始了吗？', new AbortController().signal);
        expect(second.text).toBe('刚查过，还没开始');
        // 第二句时发给模型的消息：第一句 user + 第一轮 bot 回复 + 第二句 user
        const secondPrompt = model.doStreamCalls[1]!.prompt as Array<{ role: string }>;
        expect(secondPrompt.filter((message) => message.role === 'user')).toHaveLength(2);
        expect(secondPrompt.filter((message) => message.role === 'assistant')).toHaveLength(1);

        expect(bot.turns).toEqual([
            { role: 'human', text: '这次要迁什么？' },
            { role: 'bot', text: '这是本次要迁的 2 项' },
            { role: 'human', text: '现在开始了吗？' },
            { role: 'bot', text: '刚查过，还没开始' },
        ]);
    });

    it('宿主注入的工具真的被调：migrate_state 的返回进第二次模型请求，回答落在 turns', async () => {
        const model = scriptedModel([
            () => toolCallReply('migrate_state'),
            () => textReply('库版本 5 / 7，待迁移 2 项'),
        ]);
        const bot = createMigrateBot({
            pricing: builtinModelPricing(),
            providerStrategies: builtinProviderStrategies(),
            model,
            tools: {
                migrate_state: tool({
                    description: '看状态',
                    inputSchema: z.object({}),
                    execute: async () => ({ version: { applied: 5, total: 7 }, running: false }),
                }),
            },
        });

        const reply = await bot.say('看下状态', new AbortController().signal);
        expect(reply.failed).toBeUndefined();
        expect(reply.text).toBe('库版本 5 / 7，待迁移 2 项');

        const secondPrompt = JSON.stringify(model.doStreamCalls[1]!.prompt);
        expect(secondPrompt).toContain('applied');
        expect(bot.turns).toEqual([
            { role: 'human', text: '看下状态' },
            { role: 'bot', text: '库版本 5 / 7，待迁移 2 项' },
        ]);
    });

    it('这一轮失败：原因带回，历史回滚到这一句之前（不 poison 下一句）', async () => {
        const failing = new MockLanguageModelV3({
            provider: 'stub',
            modelId: 'm',
            doStream: () => Promise.reject(new Error('网关 500')),
        });
        const bot = createMigrateBot({
            pricing: builtinModelPricing(),
            providerStrategies: builtinProviderStrategies(),
            model: failing,
        });

        const reply = await bot.say('在吗？', new AbortController().signal);
        expect(reply.failed).toBeDefined();
        expect(bot.history).toHaveLength(0);
        expect(bot.turns).toEqual([]);
    });

    it('空话不跑模型（trim 后为空直接回空）', async () => {
        const model = scriptedModel([() => textReply('不该被调用')]);
        const bot = createMigrateBot({
            pricing: builtinModelPricing(),
            providerStrategies: builtinProviderStrategies(),
            model,
        });
        expect(await bot.say('   ', new AbortController().signal)).toEqual({ text: '' });
        expect(model.doStreamCalls).toHaveLength(0);
    });
});

describe('migrateBotAvailability：只看模型配置（不碰库）', () => {
    it('没有数据根 / 没有 defaultModel 时给出原因', () => {
        const noHome = migrateBotAvailability({});
        expect(noHome.available).toBe(false);
        expect(noHome.reason).toBeDefined();
    });
});

describe('migrate-mode 的阶段 bot：不开 sqlite 也能问答', () => {
    it('POST /api/migrate/chat 走完一轮（含工具）；dbPath 指到的文件全程没被创建', async () => {
        const dir = tempDir();
        const dbPath = join(dir, 'diy.db');
        const probe: MigrationProbe = {
            applied: 5,
            total: 7,
            pending: true,
            missing: ['demo-step-a', 'demo-step-b'],
            unknown: [],
            drift: [],
        };
        const model = scriptedModel([
            () => toolCallReply('migrate_state'),
            () => textReply('还有 2 项要迁：demo-step-a / demo-step-b'),
        ]);
        const app = await createMigrateModeApp({
            autoStart: false,
            config: { dbPath, webDir: undefined } as unknown as DiyConfig,
            port: () => null,
            info: () => ({ app: 'diy' }),
            probe,
            onDone: async () => {},
            botModel: model,
        });
        const server = createServer((req, res) => {
            void app.handle(req, res);
        });
        await new Promise<void>((resolve) => {
            server.listen(0, '127.0.0.1', () => {
                resolve();
            });
        });
        try {
            const port = (server.address() as { port: number }).port;
            const base = `http://127.0.0.1:${String(port)}`;

            const before = (await (await fetch(`${base}/api/migrate/bot`)).json()) as {
                available: boolean;
                turns: unknown[];
            };
            expect(before.available).toBe(true);
            expect(before.turns).toEqual([]);

            const response = await fetch(`${base}/api/migrate/chat`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ text: '现在什么状态？' }),
            });
            expect(response.status).toBe(200);
            const body = (await response.json()) as { reply: string; turns: Array<{ role: string; text: string }> };
            expect(body.reply).toContain('demo-step-b');
            expect(body.turns).toHaveLength(2);

            // 工具返回的是宿主的闭包状态（版本 + 待迁移项），不是模型编的
            const toolResult = JSON.stringify(model.doStreamCalls[1]!.prompt);
            expect(toolResult).toContain('demo-step-a');
            expect(toolResult).toContain('"applied":5');

            // 刷新页面拿得到同一份对话（服务端内存）
            const after = (await (await fetch(`${base}/api/migrate/bot`)).json()) as { turns: unknown[] };
            expect(after.turns).toEqual(body.turns);

            // 硬边界：整个问答过程没开过 sqlite（dbPath 根本不存在）
            expect(existsSync(dbPath)).toBe(false);
        } finally {
            await new Promise<void>((resolve) => {
                server.close(() => {
                    resolve();
                });
            });
            app.close();
        }
    });

    it('migrate_start：没有待迁移项时直接说清（不 spawn worker）', async () => {
        const dir = tempDir();
        const model = scriptedModel([() => toolCallReply('migrate_start'), () => textReply('没有要迁的')]);
        const app = await createMigrateModeApp({
            autoStart: false,
            config: { dbPath: join(dir, 'diy.db'), webDir: undefined } as unknown as DiyConfig,
            port: () => null,
            info: () => ({ app: 'diy' }),
            probe: { applied: 1, total: 1, pending: false, missing: [], unknown: [], drift: [] },
            onDone: async () => {},
            botModel: model,
        });
        const server = createServer((req, res) => {
            void app.handle(req, res);
        });
        await new Promise<void>((resolve) => {
            server.listen(0, '127.0.0.1', () => {
                resolve();
            });
        });
        try {
            const port = (server.address() as { port: number }).port;
            const response = await fetch(`http://127.0.0.1:${String(port)}/api/migrate/chat`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ text: '开始迁移吧' }),
            });
            expect(response.status).toBe(200);
            const body = (await response.json()) as { reply: string };
            expect(body.reply).toBe('没有要迁的');
            // 工具真实执行过一次：第二次模型请求里看得到它的返回
            expect(JSON.stringify(model.doStreamCalls[1]!.prompt)).toContain('没有待迁移项');
            // 没 spawn 迁移 worker：库文件也没被建
            expect(existsSync(join(dir, 'diy.db'))).toBe(false);
        } finally {
            await new Promise<void>((resolve) => {
                server.close(() => {
                    resolve();
                });
            });
            app.close();
        }
    });

    it('没配模型配置时 /api/migrate/chat 回 503 + 原因（不用试就知道）', async () => {
        // 把模型配置的两个环境变量摘掉：判据是「没配置」而不是「这台机器的 env 刚好怎么样」
        const saved = { home: process.env['DIY_HOME'], model: process.env['DIY_MODEL_CONFIG'] };
        delete process.env['DIY_HOME'];
        delete process.env['DIY_MODEL_CONFIG'];
        const dir = tempDir();
        const app = await createMigrateModeApp({
            autoStart: false,
            config: { dbPath: join(dir, 'diy.db'), webDir: undefined } as unknown as DiyConfig,
            port: () => null,
            info: () => ({ app: 'diy' }),
            probe: { applied: 0, total: 1, pending: true, missing: ['x'], unknown: [], drift: [] },
            onDone: async () => {},
            botModel: undefined,
        });
        const server = createServer((req, res) => {
            void app.handle(req, res);
        });
        await new Promise<void>((resolve) => {
            server.listen(0, '127.0.0.1', () => {
                resolve();
            });
        });
        try {
            const port = (server.address() as { port: number }).port;
            const state = (await (await fetch(`http://127.0.0.1:${String(port)}/api/migrate/bot`)).json()) as {
                available: boolean;
                reason?: string;
            };
            expect(state.available).toBe(false);
            expect(state.reason).toBeDefined();
            const response = await fetch(`http://127.0.0.1:${String(port)}/api/migrate/chat`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ text: '在吗' }),
            });
            expect(response.status).toBe(503);
        } finally {
            if (saved.home !== undefined) process.env['DIY_HOME'] = saved.home;
            if (saved.model !== undefined) process.env['DIY_MODEL_CONFIG'] = saved.model;
            await new Promise<void>((resolve) => {
                server.close(() => {
                    resolve();
                });
            });
            app.close();
        }
    });
});

/** prompt 里的 content 可能是字符串或 parts 数组，取其文本 */
function textOf(content: unknown): string {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    return content.map((part) => (part as { type?: string; text?: string }).text ?? '').join('');
}
