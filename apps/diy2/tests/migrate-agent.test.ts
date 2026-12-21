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

import type { Diy2Config } from '../server/config';
import { createMigrateModeApp, type MigrationProbe } from '../server/migrate-mode';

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
    const dir = mkdtempSync(join(tmpdir(), 'diy2-migrate-agent-'));
    dirs.push(dir);
    return dir;
}

describe('migrate-mode 的 /api/migrate/agent（agent-runtime handler）', () => {
    it('POST command → NDJSON 流（text.delta + run.finished）；GET snapshot 读得到条目；库没被创建', async () => {
        const dir = tempDir();
        const dbPath = join(dir, 'diy2.db');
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
            config: { dbPath, webDir: undefined } as unknown as Diy2Config,
            port: () => null,
            info: () => ({ app: 'diy2' }),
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
        const dbPath = join(dir, 'diy2.db');
        const previousModelConfig = process.env['DIY_MODEL_CONFIG'];
        process.env['DIY_MODEL_CONFIG'] = join(modelHome, 'model.yaml');
        const model = scriptedModel([() => textReply('好的')]);
        const app = await createMigrateModeApp({
            config: {
                dbPath,
                webDir: undefined,
                workDir,
                home,
                deviceHome: undefined,
                repoRoot: null,
                tools: 'shell',
            } as unknown as Diy2Config,
            port: () => null,
            info: () => ({ app: 'diy2' }),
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
            // 与主 app 同款的通用工具 + 技能工具 + 迁移工具
            for (const name of ['read', 'write', 'edit', 'bash', 'skill', 'migrate_state', 'migrate_start']) {
                expect(toolNames).toContain(name);
            }
            // 依赖 DB 的域工具 / 需要宿主的工具一律不装
            for (const name of ['journal', 'requirement_upsert', 'batch', 'run_code', 'post_message', 'ask']) {
                expect(toolNames).not.toContain(name);
            }

            // 硬边界：没开过 sqlite（dbPath 根本不存在）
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
