// server.ts —— 最小 demo 的服务端：只依赖 agent api 包（agent-runtime 的
// createAgentService / createSafeAgent；安全模式 = 内存 store）。
//
// 没有 diy2 的 task / unit / 账本 / sqlite。安全模式唯一外部输入是模型配置（model.yaml）：
// 没显式给 DIY_HOME / DIY_MODEL_CONFIG 时，借本仓 lab 数据根（run/diy2/lab）的 model.yaml
// —— 只读配置，不碰库（demo 没有库）。
//
// 隔离（批 20 / u66）：agent 级的状态（身份 / 工作目录 / 工具）按 agent 定义各一份；
// 线程级的状态（contextSession：YAML 信封 + 步间增量）按 threadId 各一份 —— 不再有模块级
// 全局共享的 contextSession / WORKDIR。threadId 约定 `<agentId>/<会话名>`（缺省 agentId = default）；
// 同一 threadId 换 agent 视为同一会话换执行者（thread 是会话地址，agent 是执行者）。

import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, resolve } from 'node:path';

import { localISOString } from '@diy-agent/time';

import { staticFileOf } from './static';

import type { ToolSet } from 'ai';
import { tool } from 'ai';
import { WebSocketServer, type WebSocket } from 'ws';
import { z } from 'zod';

import { bindAguiWs, createAguiHandler } from '@diy-agent/agui-compat';
import { ChannelServerBinding } from '@diy-agent/rpc';
import { WsTransport } from '@diy-agent/rpc/ws';
import {
    builtinModelPricing,
    builtinProviderStrategies,
    createAgentContext,
    createAgentService,
    createFileModelStore,
    createFileStore,
    createMemoryStore,
    createNodeHandler,
    createSafeAgent,
    createStaticModelStore,
    DEFAULT_HUMAN,
    skillProviderOf,
    type AgentContextSession,
} from '@diy-agent/agent-runtime';
import { buildTools, detectPreferredShell, makeShellTool } from '@diy-agent/tools';

const repoRoot = resolve(import.meta.dirname, '..', '..');
if (process.env['DIY_HOME'] === undefined && process.env['DIY_MODEL_CONFIG'] === undefined) {
    const fallback = join(repoRoot, 'run', 'diy2', 'lab');
    if (existsSync(join(fallback, 'model.yaml'))) process.env['DIY_HOME'] = fallback;
}

const PORT = Number(process.env['DEMO_PORT'] ?? '5300');
const DIST = join(import.meta.dirname, 'dist');
/** 线程 store 实例：memory（缺省）/ file（DEMO_STORE_DIR） */
const STORE_KIND = process.env['DEMO_STORE'] ?? 'memory';
const STORE_DIR = process.env['DEMO_STORE_DIR'] ?? join(repoRoot, 'run', 'agent-demo', 'store');
/** 模型 store 实例：file（缺省 = 读 model.yaml）/ static（宿主注入目录；demo 原先没给选项 = 空目录） */
const MODEL_STORE_KIND = process.env['DEMO_MODEL_STORE'] ?? 'file';
/** 工具的工作目录（read / write / edit / bash 的相对路径基准；DEMO_WORKDIR 可换） */
const WORKDIR = process.env['DEMO_WORKDIR'] ?? join(repoRoot, 'run', 'agent-demo', 'workspace');

/** 聊天里吐 A2UI 的模型侧说明（与 diy2 同一口径：v1.0 消息数组 + 最小例子） */
const A2UI_HINT =
    '要直接给用户看界面（而不只是文字）时，在回复正文里写一个 `a2ui` 围栏代码块：' +
    '内容是 **A2UI 1.0** 消息数组（JSON 数组，每条带 `"version":"1.0"`：`createSurface` → `updateComponents` → `updateDataModel`），' +
    '前端会把它画成真组件（不写 HTML/CSS/JS，只发组件名+属性+`{"path":"/x"}` 数据绑定）。' +
    'Basic Catalog 可用组件：Text / Image / Icon / Row / Column / List / Card / Tabs / Modal / Divider / ' +
    'Button / TextField / CheckBox / ChoicePicker / Slider / DateTimeInput / Video / AudioPlayer。' +
    '注意：Text 只支持 `text` 与 `variant`（`caption` / `body`），不要写 `usageHint` 等未定义字段；' +
    'Card 用 `child` 指向唯一子组件，Column/Row 用 `children` 数组；组件属性必须是 Basic Catalog 里的字段。' +
    '也可以写 `a2ui-express` 围栏（更省 token 的 DSL：`root = Column([t1])` / `t1 = Text("你好")`）；' +
    '流程图 / 时序图用 `mermaid` 围栏。最小例子：\n```a2ui\n' +
    '[{"version":"1.0","createSurface":{"surfaceId":"s1","catalogId":"https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json"}},' +
    '{"version":"1.0","updateComponents":{"surfaceId":"s1","components":[' +
    '{"id":"root","component":"Column","children":["t1","b1"]},' +
    '{"id":"t1","component":"Text","text":"你好"},' +
    '{"id":"b1","component":"Button","variant":"primary","child":"b1t",' +
    '"action":{"event":{"name":"ping","context":{}}}},' +
    '{"id":"b1t","component":"Text","text":"点我"}]}}]\n```';

/** 技能目录（DEMO_SKILLS_DIR 可换；缺省 apps/agent-demo/skills；不扫宿主的 ~/.agents/skills） */
const SKILLS_DIR = process.env['DEMO_SKILLS_DIR'] ?? join(import.meta.dirname, 'skills');
const skills = skillProviderOf({
    cwd: WORKDIR,
    customDirs: [SKILLS_DIR],
    bundledRoots: [],
    globalRoot: join(repoRoot, 'run', 'agent-demo', 'no-global'),
});

/** 一个 agent 的定义（agent 级状态：身份 / 工作目录 / 情境说明） */
interface DemoAgentDef {
    id: string;
    bot: { id: string; name: string; color: string; persona: string; modelKey: string };
    workdir: string;
    /** 每轮现算的情境说明（自由文本 → system 的 context 块） */
    note: string;
}

const DEMO_AGENTS: readonly DemoAgentDef[] = [
    {
        id: 'default',
        bot: {
            id: 'demo-bot',
            name: '演示助手',
            color: '#6366f1',
            persona:
                '你在一个最小 demo 页面里（不是 diy2）。回答简洁，可用 Markdown 排版；' +
                '问时间用 now 工具，要求回显文本用 echo 工具；读写文件用 read / write / edit，跑命令用 bash；' +
                '用户要图/表/卡片时，用 ```a2ui 围栏（A2UI 1.0 消息数组）画出来。',
            modelKey: '',
        },
        workdir: WORKDIR,
        note: '这是一个最小 demo：只依赖 @diy-agent/agent-* api 包（a2ui 是可选渲染扩展）；没有任务域、没有 sqlite，存储是内存。可演示：read / write / edit / bash / now / echo / skill 工具、Markdown 排版、执行步骤明细、上下文占用与手动压缩、`/skill:<名>` 引用（如 `/skill:demo 介绍一下自己`）。',
    },
    {
        id: 'reviewer',
        bot: {
            id: 'demo-reviewer',
            name: '审阅助手',
            color: '#0ea5e9',
            persona:
                '你是 demo 的第二个 agent（审阅助手），和「演示助手」各有自己的会话、上下文与工作目录。' +
                '回答简洁，可用 Markdown 排版；读写文件用 read / write / edit，跑命令用 bash；问时间用 now。',
            modelKey: '',
        },
        workdir: process.env['DEMO_WORKDIR_REVIEWER'] ?? join(repoRoot, 'run', 'agent-demo', 'workspace-reviewer'),
        note: '这是 demo 的第二个 agent：与「演示助手」共用同一条 runtime / store，但 agent 定义（身份、工作目录）各一份；用来验证多 agent 会话隔离。',
    },
];
for (const def of DEMO_AGENTS) mkdirSync(def.workdir, { recursive: true });

/** threadId 约定 `<agentId>/<会话名>`（无前缀 = default）；前缀不是已注册 agent → 抛错 */
function agentDefOfThread(threadId: string): DemoAgentDef {
    const slash = threadId.indexOf('/');
    const prefix = slash === -1 ? '' : threadId.slice(0, slash);
    if (prefix === '') return DEMO_AGENTS[0]!;
    const def = DEMO_AGENTS.find((item) => item.id === prefix);
    if (def === undefined) {
        throw new Error(
            `未知的 agent 前缀：${prefix}（threadId 应形如 <agentId>/<会话名>；已注册：${DEMO_AGENTS.map((item) => item.id).join(' / ')}）`,
        );
    }
    return def;
}

/** 线程级结构化上下文（YAML 信封：vars / mounts；每步增量各线程自己算）—— 按 (agent, threadId) 一份 */
const contextSessions = new Map<string, AgentContextSession>();

function contextSessionOf(def: DemoAgentDef, threadId: string): AgentContextSession {
    const key = `${def.id}:${threadId}`;
    let session = contextSessions.get(key);
    if (session === undefined) {
        session = createAgentContext({
            sections: [
                {
                    key: 'identity',
                    help: { type: 'string', desc: '身份与行为指令' },
                    value: () => `你是「${def.bot.name}」，这个实体的专属 bot。\n${def.bot.persona}`,
                },
                {
                    key: 'cwd',
                    help: { type: 'object', desc: '工具工作目录', properties: { path: { type: 'string' } } },
                    value: () => ({ path: def.workdir }),
                },
                {
                    key: 'skills',
                    help: { type: 'object', desc: '技能索引（名字 → 说明）' },
                    value: () => Object.fromEntries(skills.list().map((item) => [item.name, item.desc])),
                },
                {
                    key: 'mounts',
                    help: { type: 'object', desc: '可挂载资源（技能正文等）' },
                    value: () =>
                        Object.fromEntries(
                            skills
                                .list()
                                .map((item) => [
                                    `skill:${item.name}`,
                                    { desc: item.desc, path: item.path ?? '', source: item.source ?? 'custom' },
                                ]),
                        ),
                },
            ],
        });
        // 首屏快照就有 vars / mounts（之后 system 逐字稳定）
        session.system();
        contextSessions.set(key, session);
    }
    return session;
}

const shellSpec = detectPreferredShell();
const shellKind = shellSpec.kind === 'pwsh' ? 'pwsh' : 'bash';

/** 每个 agent 一套工具（工作目录 = 该 agent 的 workdir，各 agent 不共用） */
function toolsOf(def: DemoAgentDef): ToolSet {
    const shellTools: ToolSet = {
        [shellKind]: makeShellTool(shellSpec, {
            cwd: def.workdir,
            limits: { bashTimeoutMs: 120_000 },
        }),
    };
    return buildTools({
        cwd: def.workdir,
        extraTools: {
            ...shellTools,
            now: tool({
                description: '返回当前本地时间（ISO）',
                inputSchema: z.object({}),
                execute: async () => ({ now: localISOString(new Date()) }),
            }),
            echo: tool({
                description: '把输入的文本原样回显（演示工具调用 / 执行步骤明细）',
                inputSchema: z.object({ text: z.string() }),
                execute: async ({ text }) => ({ echo: text }),
            }),
        },
    });
}

/** 每个 agent 一份 adapter（身份 / 工具 / 工作目录 / 线程级 contextSession 工厂） */
const agents = Object.fromEntries(
    DEMO_AGENTS.map((def) => [
        def.id,
        createSafeAgent({
            human: DEFAULT_HUMAN,
            skills,
            pricing: builtinModelPricing(),
            providerStrategies: builtinProviderStrategies(),
            // 闭包固定 def：agent 自己的上下文定义不按 threadId 猜（与路由一致由 bridge 校验）
            contextSession: (threadId) => contextSessionOf(def, threadId),
            bot: def.bot,
            tools: toolsOf(def),
            toolsHint: {
                now: '问时间时用 now',
                echo: '要回显文本时用 echo',
                files: `读写文件用 read / write / edit，工作目录 ${def.workdir}`,
                shell: `跑命令用 ${shellKind}`,
            },
            context: () => `${def.note}工具工作目录是 ${def.workdir}（可用 DEMO_WORKDIR 环境变量配置）。${A2UI_HINT}`,
        }),
    ]),
);

// 统一服务入口（批 18 / u57）：runtime + handler 用 @diy-agent/agent-runtime 的 createAgentService 一把给；
// 主 app 聊天将来走同一入口，只换 tools / adapter 配置。
const { handler: agentHandler, runtime: agentRuntime } = createAgentService({
    basePath: '/api/agent',
    store: STORE_KIND === 'file' ? createFileStore({ dir: STORE_DIR }) : createMemoryStore(),
    modelStore: MODEL_STORE_KIND === 'static' ? createStaticModelStore([]) : createFileModelStore(),
    skills,
    context: (threadId) => {
        let def: DemoAgentDef;
        try {
            def = agentDefOfThread(threadId);
        } catch {
            return {};
        }
        const values = contextSessionOf(def, threadId).snapshot() ?? {};
        const { mounts, ...vars } = values;
        return {
            vars,
            ...(mounts !== null && typeof mounts === 'object' ? { mounts: mounts as Record<string, unknown> } : {}),
        };
    },
    agents,
});

/**
 * 命令体校验：threadId 决定 agent 归属（前缀），agentId 必须与之一致（缺省补齐）。
 * 避免「按 agentId 执行、按 threadId 取上下文」两条路由不一致。
 */
function normalizeCommandPayload(
    parsed: unknown,
): { ok: true; body: Record<string, unknown> } | { ok: false; error: string } {
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { ok: false, error: 'body 必须是对象' };
    }
    const record = parsed as Record<string, unknown>;
    const threadId = record['threadId'];
    if (typeof threadId !== 'string' || threadId === '') return { ok: false, error: '缺 threadId' };
    let def: DemoAgentDef;
    try {
        def = agentDefOfThread(threadId);
    } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
    const agentId = record['agentId'];
    if (agentId !== undefined && agentId !== def.id) {
        return {
            ok: false,
            error: `agentId（${String(agentId)}）与 threadId 前缀（${def.id}）不一致：threadId=${threadId}`,
        };
    }
    return { ok: true, body: { ...record, agentId: def.id } };
}

function jsonError(status: number, error: string): Response {
    return new Response(JSON.stringify({ error }), {
        status,
        headers: { 'content-type': 'application/json; charset=utf-8' },
    });
}

/**
 * demo 域的前置校验（WHATWG 层，传输无关）：通过后交给 agent-runtime 的 handler；失败直接回 400 JSON。
 * 传输适配（node http ↔ WHATWG、流式背压、client 断开 → abort run）在 createNodeHandler 里。
 */
async function guardAgentRequest(req: Request): Promise<Request | Response> {
    const url = new URL(req.url);
    if (req.method === 'GET' && url.pathname === '/api/agent/snapshot') {
        const threadId = url.searchParams.get('threadId');
        if (threadId !== null && threadId !== '') {
            try {
                agentDefOfThread(threadId);
            } catch (error) {
                return jsonError(400, error instanceof Error ? error.message : String(error));
            }
        }
    }
    if (req.method === 'POST' && url.pathname === '/api/agent/command') {
        let parsed: unknown;
        try {
            parsed = await req.json();
        } catch {
            return jsonError(400, 'body 不是合法 JSON');
        }
        const normalized = normalizeCommandPayload(parsed);
        if (!normalized.ok) return jsonError(400, normalized.error);
        const headers = new Headers(req.headers);
        headers.delete('content-length');
        return new Request(req.url, {
            method: req.method,
            headers,
            body: JSON.stringify(normalized.body),
            signal: req.signal,
        });
    }
    return req;
}

/** node http 挂载：createNodeHandler（传输）+ demo 校验 + agent handler */
const nodeHandler = createNodeHandler(async (req) => {
    const guarded = await guardAgentRequest(req);
    return guarded instanceof Response ? guarded : agentHandler(guarded);
});

/** AG-UI 1.0 兼容出口（探针）：POST /agui（HTTP+SSE 标准 binding）—— 同一条 runtime，只是多开一条出口 */
const aguiHandler = createAguiHandler({ runtime: agentRuntime });
const aguiNodeHandler = createNodeHandler(aguiHandler);

/**
 * AG-UI over WS 出口（/agui-ws）：在 diy-rpc 的 WS 通道上跑 AG-UI 自定义传输绑定
 * （`agui.run` serverStream + `agui.snapshot` unary）—— 同一条 runtime，与 /agui、/api/agent 并存。
 */
const AGUI_WS_PATH = '/agui-ws';
const aguiWss = new WebSocketServer({ noServer: true });
aguiWss.on('connection', (socket: WebSocket) => {
    const binding = new ChannelServerBinding(new WsTransport(socket));
    bindAguiWs(binding, { runtime: agentRuntime });
});

const MIME: Record<string, string> = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
};

const server = createServer((req, res) => {
    void (async () => {
        const url = new URL(req.url ?? '/', 'http://localhost');
        if (url.pathname === '/agui') {
            await aguiNodeHandler(req, res);
            return;
        }
        if (url.pathname === '/api/agent' || url.pathname.startsWith('/api/agent/')) {
            await nodeHandler(req, res);
            return;
        }
        const rel = url.pathname === '/' ? '/index.html' : url.pathname;
        // 用 relative() 判「在 dist 内」（不用 startsWith：共同前缀的兄弟目录会误判）
        const resolved = staticFileOf(DIST, rel);
        if (resolved === undefined) {
            res.writeHead(403);
            res.end();
            return;
        }
        let file = resolved;
        if (!existsSync(file) || !statSync(file).isFile()) file = join(DIST, 'index.html');
        if (!existsSync(file)) {
            res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8' });
            res.end('先构建：./sha.sh build');
            return;
        }
        res.writeHead(200, { 'content-type': MIME[extname(file)] ?? 'application/octet-stream' });
        res.end(readFileSync(file));
    })().catch((error: unknown) => {
        res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
        res.end(error instanceof Error ? error.message : String(error));
    });
});

// WebSocket upgrade：只接 /agui-ws（别的 upgrade 一律断开，不抢别人的连接）
server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname !== AGUI_WS_PATH) {
        socket.destroy();
        return;
    }
    aguiWss.handleUpgrade(req, socket, head, (ws) => aguiWss.emit('connection', ws, req));
});

server.listen(PORT, '127.0.0.1', () => {
    console.log(
        `[agent-demo] http://127.0.0.1:${String(PORT)}（只依赖 agent-* api 包；store=${STORE_KIND}${STORE_KIND === 'file' ? `@${STORE_DIR}` : ''}；modelStore=${MODEL_STORE_KIND}；agents=${DEMO_AGENTS.map((def) => `${def.id}@${def.workdir}`).join(' / ')}；agui ws=ws://127.0.0.1:${String(PORT)}${AGUI_WS_PATH}）`,
    );
});
