// migrate-agent.test.ts —— 迁移页助手走 @diy-agent/agent-runtime（安全模式 + 内存 store）：
// POST /api/migrate/agent/command → NDJSON 流；GET /api/migrate/agent/snapshot。
//
// 硬边界同 migrate-bot：整个问答过程不开 sqlite（dbPath 根本不存在）。

import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { LanguageModelV3StreamPart, LanguageModelV3StreamResult, LanguageModelV3Usage } from '@ai-sdk/provider';
import { MockLanguageModelV3 } from 'ai/test';
import { afterEach, describe, expect, it } from 'vitest';

import { decodeNdjson, type AgentEvent } from '@diy-agent/agent-protocol';

import type { DiyConfig } from '@diy-agent/diy-runtime';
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
    const dir = mkdtempSync(join(tmpdir(), 'diy-migrate-agent-'));
    dirs.push(dir);
    return dir;
}

describe('migrate-mode 的 /api/migrate/agent（agent-runtime handler）', () => {
    it('POST command → NDJSON 流（text.delta + run.finished）；GET snapshot 读得到条目；库没被创建', async () => {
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
        const model = scriptedModel([() => textReply('还有 2 项要迁：demo-step-a / demo-step-b')]);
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

            const emptySnapshot = (await (await fetch(`${base}/api/migrate/agent/snapshot?threadId=migrate`)).json()) as {
                items: unknown[];
            };
            expect(emptySnapshot.items).toEqual([]);

            const response = await fetch(`${base}/api/migrate/agent/command`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ threadId: 'migrate', command: { type: 'user.message', text: '现在什么状态？' } }),
            });
            expect(response.status).toBe(200);
            expect(response.headers.get('content-type')).toContain('application/x-ndjson');
            const events = (await response.text())
                .split('\n')
                .map(decodeNdjson)
                .filter((event): event is AgentEvent => event !== undefined);
            // progress / turn.usage 是轮内节流遥测（与 safe-agent.test 同口径过滤），内容事件按固定顺序；
            // 执行视图新增的 step 条目让末尾有两个 item（step 明细 + assistant 条目）；
            // 收尾的 context.changed = 宿主上下文（vars 树）有变化时 runtime 发的最后一条
            const contentTypes = events
                .map((event) => event.type)
                .filter((type) => type !== 'progress' && type !== 'turn.usage');
            expect(contentTypes).toEqual([
                'item',
                'run.started',
                'text.delta',
                'context.usage',
                'item',
                'item',
                'context.changed',
                'run.finished',
            ]);
            const delta = events.find((event) => event.type === 'text.delta');
            expect(delta?.type === 'text.delta' && delta.delta).toContain('demo-step-b');

            // 刷新页面拿得到同一份对话（服务端内存 store）
            const after = (await (await fetch(`${base}/api/migrate/agent/snapshot?threadId=migrate`)).json()) as {
                items: Array<{ type?: string; text?: string }>;
            };
            // 快照现在还会带执行视图的 step 条目（无 text）——只看对话条目（与 safe-agent.test 同口径）
            const chatItems = after.items.filter((item) => item.type === 'chat');
            expect(chatItems.map((item) => item.text)).toEqual(['现在什么状态？', '还有 2 项要迁：demo-step-a / demo-step-b']);

            // 硬边界：没开过 sqlite（dbPath 根本不存在）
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
});

// ── ##162：迁移页助手「尽量和主 app 一致」（上下文 / 技能 / 工具 / 默认模型）──
// 用户口径（2026-12-21）：内存版本即可 —— 除 model 读文件外一律内存，不碰 file / db repo。

const MODEL_YAML = `defaultModel: main@acme/fast
customProviders:
  acme:
    accounts:
      - type: apiKey
        name: main
        data:
          value: sk-acme-1234
`;

const PROVIDERS_CUSTOM_YAML = `acme:
  id: acme
  npm: '@ai-sdk/openai-compatible'
  api: https://acme.example/v1
  models:
    fast:
      id: fast
      name: Acme Fast
      limit:
        context: 128000
        output: 4096
`;

const SKILL_MD = `---
name: demo-skill
description: 迁移救急技能（DEMO-SKILL-MARKER）
---

# 迁移救急技能正文（DEMO-SKILL-BODY）
`;

describe('migrate-mode 的助手：上下文 / 技能 / 工具 / 模型目录与主 app 同款', () => {
    it('AGENTS.md 链 + 技能索引进 system；工具 = read/write/edit/bash + skill + 迁移工具；模型目录读 model.yaml；不建库', async () => {
        const dir = tempDir();
        const workDir = join(dir, 'work');
        const home = join(dir, 'home');
        const modelHome = join(dir, 'model-home');
        mkdirSync(join(workDir, '.agents', 'skills', 'demo-skill'), { recursive: true });
        mkdirSync(home, { recursive: true });
        mkdirSync(modelHome, { recursive: true });
        writeFileSync(join(workDir, 'AGENTS.md'), '# 项目规则\nMARKER-AGENTS-RULE\n', 'utf8');
        writeFileSync(join(workDir, '.agents', 'skills', 'demo-skill', 'SKILL.md'), SKILL_MD, 'utf8');
        writeFileSync(join(modelHome, 'model.yaml'), MODEL_YAML, 'utf8');
        writeFileSync(join(modelHome, 'providers.custom.yaml'), PROVIDERS_CUSTOM_YAML, 'utf8');
        const dbPath = join(dir, 'diy.db');
        const previousModelConfig = process.env['DIY_MODEL_CONFIG'];
        process.env['DIY_MODEL_CONFIG'] = join(modelHome, 'model.yaml');
        const model = scriptedModel([
            () => toolCallReply('read_page'),
            () =>
                toolCallReply('guide_page', {
                    steps: [
                        { text: '开始迁移', note: '第 1 步：点这里开始' },
                        { text: '看详情', note: '第 2 步：看计划' },
                    ],
                }),
            () => toolCallReply('act_page', { action: 'click', target: { text: '展开' } }),
            () => textReply('页面上有「开始迁移」按钮，已帮你高亮'),
        ]);
        const app = await createMigrateModeApp({
            autoStart: false,
            config: {
                dbPath,
                webDir: undefined,
                workDir,
                home,
                deviceHome: undefined,
                repoRoot: null,
                tools: 'shell',
            } as unknown as DiyConfig,
            port: () => null,
            info: () => ({ app: 'diy' }),
            probe: { applied: 5, total: 7, pending: true, missing: ['demo-step-a'], unknown: [], drift: [] },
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
        let pageLoopStopped = false;
        let pagePolled = 0;
        const pageCommands: string[] = [];
        let pageLoop: Promise<void> | undefined;
        try {
            const port = (server.address() as { port: number }).port;
            const base = `http://127.0.0.1:${String(port)}`;

            // 模拟迁移屏的页面桥：长轮询取请求 → 算/回一份 aria 快照
            pageLoop = (async (): Promise<void> => {
                while (!pageLoopStopped) {
                    try {
                        const polled = await fetch(`${base}/api/migrate/page/poll?timeoutMs=500&caps=snapshot,guide,act`);
                        if (pageLoopStopped) return;
                        if (polled.status !== 200) continue;
                        const body = (await polled.json()) as {
                            requestId?: string;
                            method?: string;
                            params?: Record<string, unknown>;
                        };
                        if (typeof body.requestId !== 'string' || pageLoopStopped) return;
                        pagePolled += 1;
                        pageCommands.push(body.method ?? '');
                        const result =
                            body.method === 'page.guide'
                                ? { found: true, matched: '开始迁移', steps: [] }
                                : body.method === 'page.act'
                                  ? { ok: true, matched: '展开' }
                                  : '- main:\n  - button "开始迁移"';
                        await fetch(`${base}/api/migrate/page/reply`, {
                            method: 'POST',
                            headers: { 'content-type': 'application/json' },
                            body: JSON.stringify({ requestId: body.requestId, result }),
                        });
                    } catch {
                        if (pageLoopStopped) return;
                        await new Promise((resolve) => {
                            setTimeout(resolve, 20);
                        });
                    }
                }
            })();

            // 模型目录来自主 app 同一份 model.yaml（file model store）
            const snapshot = (await (await fetch(`${base}/api/migrate/agent/snapshot?threadId=migrate`)).json()) as {
                model?: { options?: Array<{ modelKey: string }> };
                skills?: Array<{ name: string }>;
            };
            expect(snapshot.model?.options?.map((option) => option.modelKey)).toContain('main@acme/fast');
            expect(snapshot.skills?.map((item) => item.name)).toContain('demo-skill');

            const response = await fetch(`${base}/api/migrate/agent/command`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ threadId: 'migrate', command: { type: 'user.message', text: '现在什么状态？' } }),
            });
            expect(response.status).toBe(200);
            await response.text();

            const call = model.doStreamCalls[0]!;
            const prompt = call.prompt as Array<{ role: string; content: unknown }>;
            const system = prompt.find((message) => message.role === 'system');
            const systemText = typeof system?.content === 'string' ? system.content : JSON.stringify(system?.content);
            // 规则上下文（AGENTS.md 链）与身份进 system
            expect(systemText).toContain('MARKER-AGENTS-RULE');
            expect(systemText).toContain('迁移助手');
            // 技能索引进 vars.skills / systemNote
            expect(systemText).toContain('demo-skill');

            const toolNames = (call.tools ?? []).map((tool) => tool.name);
            // 与主 app 同款的通用工具 + 技能工具 + 迁移工具 + 页面读取 + 代码工具
            for (const name of [
                'read',
                'write',
                'edit',
                'bash',
                'skill',
                'migrate_state',
                'migrate_start',
                'read_page',
                'guide_page',
                'act_page',
                'run_code',
            ]) {
                expect(toolNames).toContain(name);
            }
            // 依赖 DB 的域工具 / 需要宿主的工具一律不装
            for (const name of ['journal', 'workitem_upsert', 'batch', 'post_message', 'ask']) {
                expect(toolNames).not.toContain(name);
            }

            // 模型调 read_page → 页面桥取回 aria 快照 → 第二次请求的 prompt 里带着它；
            // 再调 guide_page → 下发 page.guide 命令 → 拿到 {found, matched}
            expect(pagePolled).toBe(3);
            expect(pageCommands).toEqual(['a11y.snapshot', 'page.guide', 'page.act']);
            const secondPrompt = JSON.stringify(model.doStreamCalls[1]?.prompt ?? []);
            expect(secondPrompt).toContain('开始迁移');
            const thirdPrompt = JSON.stringify(model.doStreamCalls[2]?.prompt ?? []);
            expect(thirdPrompt).toContain('found');
            const fourthPrompt = JSON.stringify(model.doStreamCalls[3]?.prompt ?? []);
            expect(fourthPrompt).toContain('展开');

            // 硬边界：没开过 sqlite（dbPath 根本不存在）
            expect(existsSync(dbPath)).toBe(false);
        } finally {
            pageLoopStopped = true;
            await pageLoop;
            if (previousModelConfig === undefined) delete process.env['DIY_MODEL_CONFIG'];
            else process.env['DIY_MODEL_CONFIG'] = previousModelConfig;
            await new Promise<void>((resolve) => {
                server.close(() => {
                    resolve();
                });
            });
            app.close();
        }
    });

    it('模型选择与压缩：model.set 改线程模型 / effort；compact 折叠历史；快照带 defaultModelKey', async () => {
        const dir = tempDir();
        const workDir = join(dir, 'work');
        const home = join(dir, 'home');
        const modelHome = join(dir, 'model-home');
        mkdirSync(workDir, { recursive: true });
        mkdirSync(home, { recursive: true });
        mkdirSync(modelHome, { recursive: true });
        writeFileSync(join(modelHome, 'model.yaml'), MODEL_YAML, 'utf8');
        writeFileSync(join(modelHome, 'providers.custom.yaml'), PROVIDERS_CUSTOM_YAML, 'utf8');
        const dbPath = join(dir, 'diy.db');
        const previousModelConfig = process.env['DIY_MODEL_CONFIG'];
        process.env['DIY_MODEL_CONFIG'] = join(modelHome, 'model.yaml');
        const seen: Array<Record<string, unknown> | undefined> = [];
        let index = 0;
        const replies = ['第一答', '第二答', '第三答'];
        const model = new MockLanguageModelV3({
            provider: 'stub',
            modelId: 'm',
            doStream: (options) => {
                seen.push(options.providerOptions as Record<string, unknown> | undefined);
                const text = replies[Math.min(index, replies.length - 1)]!;
                index += 1;
                return Promise.resolve(textReply(text));
            },
        });
        const app = await createMigrateModeApp({
            autoStart: false,
            config: {
                dbPath,
                webDir: undefined,
                workDir,
                home,
                deviceHome: undefined,
                repoRoot: null,
                tools: 'shell',
            } as unknown as DiyConfig,
            port: () => null,
            info: () => ({ app: 'diy' }),
            probe: { applied: 5, total: 7, pending: true, missing: ['demo-step-a'], unknown: [], drift: [] },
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
            const snapshotOf = async (): Promise<{
                items: Array<{ type?: string; text?: string; data?: Record<string, unknown> }>;
                model?: { modelKey?: string; reasoningEffort?: string; defaultModelKey?: string; options?: unknown[] };
            }> =>
                (await (await fetch(`${base}/api/migrate/agent/snapshot?threadId=migrate`)).json()) as {
                    items: Array<{ type?: string; text?: string; data?: Record<string, unknown> }>;
                    model?: { modelKey?: string; reasoningEffort?: string; defaultModelKey?: string; options?: unknown[] };
                };
            const command = async (body: Record<string, unknown>): Promise<AgentEvent[]> => {
                const response = await fetch(`${base}/api/migrate/agent/command`, {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ threadId: 'migrate', command: body }),
                });
                expect(response.status).toBe(200);
                return (await response.text())
                    .split('\n')
                    .map(decodeNdjson)
                    .filter((event): event is AgentEvent => event !== undefined);
            };

            // 快照里带默认模型键（空串 modelKey = 跟它；模型的 effort 档位按它查）
            expect((await snapshotOf()).model?.defaultModelKey).toBe('main@acme/fast');

            // model.set：切换模型 + 推理强度，回 model.changed，快照可见
            const changed = await command({ type: 'model.set', modelKey: 'main@acme/fast', reasoningEffort: 'high' });
            const modelChanged = changed.find((event) => event.type === 'model.changed');
            expect(modelChanged?.type === 'model.changed' && modelChanged.model.modelKey).toBe('main@acme/fast');
            expect(modelChanged?.type === 'model.changed' && modelChanged.model.reasoningEffort).toBe('high');
            const afterSet = await snapshotOf();
            expect(afterSet.model?.modelKey).toBe('main@acme/fast');
            expect(afterSet.model?.reasoningEffort).toBe('high');

            // 下一轮请求带上 effort（providerOptions 键 = 模型键里的 provider）
            await command({ type: 'user.message', text: '在吗' });
            expect(seen[0]).toEqual({ acme: { reasoningEffort: 'high' } });

            // 压缩：折叠历史，落 compact 条目；压缩后还能继续对话
            const compactEvents = await command({ type: 'compact', keepTurns: 0 });
            expect(compactEvents.some((event) => event.type === 'notice' && event.kind === 'compacted')).toBe(true);
            const afterCompact = await snapshotOf();
            expect(afterCompact.items.some((item) => item.type === 'compact')).toBe(true);
            // 较早的对话被折叠掉了（只剩压缩后的 summary 条目）
            expect(afterCompact.items.filter((item) => item.type === 'chat')).toHaveLength(0);

            await command({ type: 'user.message', text: '压缩后再问' });
            expect(seen).toHaveLength(2);
            const afterNext = await snapshotOf();
            expect(afterNext.items.some((item) => item.type === 'chat' && item.text === '压缩后再问')).toBe(true);

            // 硬边界：没开过 sqlite
            expect(existsSync(dbPath)).toBe(false);
        } finally {
            if (previousModelConfig === undefined) delete process.env['DIY_MODEL_CONFIG'];
            else process.env['DIY_MODEL_CONFIG'] = previousModelConfig;
            await new Promise<void>((resolve) => {
                server.close(() => {
                    resolve();
                });
            });
            app.close();
        }
    });
});
