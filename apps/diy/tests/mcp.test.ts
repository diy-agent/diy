// mcp.test.ts —— 通用 MCP 客户端：配置解析 / 工具命名与合并 / 失败降级 / 生命周期清理。
//
// 需求口径（Work #246）：
//   · 读标准 mcpServers 配置（Claude Desktop 同格式：command / args / env）
//   · 用 @ai-sdk/mcp createMCPClient 拉每个 server 的工具，带 server 前缀合并进 ToolSet
//   · 连不上 / 启动失败 / 拉工具报错只告警并继续，不阻断主流程
//   · 无配置时什么都不连；关闭时清理连接

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
    allocateMcpToolNames,
    McpHub,
    parseMcpConfig,
    readMcpConfig,
    type McpClient,
    type McpClientFactory,
    type McpLog,
    type McpServerConfig,
} from '../server/mcp';

// 测试用最小 MCP stdio server：运行时写进临时目录（不往仓库放 .js/.mjs 产物）
const ECHO_SERVER_SOURCE = String.raw`#!/usr/bin/env node
// 测试用的最小 MCP stdio server（中性示例）：只实现工具列表与 echo 调用，
// 用来验证 @ai-sdk/mcp 的真实 stdio 握手 / 工具拉取 / 工具调用链路。
import { createInterface } from 'node:readline';

const send = (message) => {
    process.stdout.write(JSON.stringify(message) + '\n');
};

const sendResult = (id, result) => {
    send({ jsonrpc: '2.0', id, result });
};

const sendError = (id, code, message) => {
    send({ jsonrpc: '2.0', id, error: { code, message } });
};

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
    if (line.trim() === '') return;
    let message;
    try {
        message = JSON.parse(line);
    } catch {
        return;
    }
    const { id, method, params } = message;
    if (id === undefined) return; // notification
    if (method === 'server/discover') {
        sendError(id, -32601, 'Method not found');
        return;
    }
    if (method === 'initialize') {
        sendResult(id, {
            protocolVersion: typeof params?.protocolVersion === 'string' ? params.protocolVersion : '2025-11-25',
            capabilities: { tools: {} },
            serverInfo: { name: 'echo-fixture', version: '1.0.0' },
        });
        return;
    }
    if (method === 'tools/list') {
        sendResult(id, {
            tools: [
                {
                    name: 'echo',
                    description: 'Echo text back',
                    inputSchema: {
                        type: 'object',
                        properties: { text: { type: 'string' } },
                        required: ['text'],
                    },
                },
            ],
        });
        return;
    }
    if (method === 'tools/call') {
        const text = typeof params?.arguments?.text === 'string' ? params.arguments.text : '';
        sendResult(id, {
            content: [{ type: 'text', text: 'echo:' + text }],
        });
        return;
    }
    if (method === 'ping') {
        sendResult(id, {});
        return;
    }
    sendError(id, -32601, 'Method not found: ' + String(method));
});
`;
const tempDirs: string[] = [];

function tempHome(): string {
    const dir = mkdtempSync(join(tmpdir(), 'diy-mcp-'));
    tempDirs.push(dir);
    return dir;
}

function captureLog(): { log: McpLog; warnings: Array<{ message: string; data?: Record<string, unknown> }> } {
    const warnings: Array<{ message: string; data?: Record<string, unknown> }> = [];
    return {
        warnings,
        log: {
            warn: (message, data) => {
                warnings.push({ message, ...(data === undefined ? {} : { data }) });
            },
        },
    };
}

function fakeClient(tools: Record<string, unknown>, state?: { closed: boolean }): McpClient {
    return {
        tools: async () => tools,
        close: async () => {
            if (state !== undefined) state.closed = true;
        },
    };
}

const demoServer = (name: string, overrides: Partial<McpServerConfig> = {}): McpServerConfig => ({
    name,
    command: process.execPath,
    args: ['-e', ''],
    env: {},
    ...overrides,
});

afterEach(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('mcpServers 配置解析', () => {
    it('按 Claude Desktop 的 mcpServers 格式读出 command / args / env；缺 args / env 用空值', () => {
        const parsed = parseMcpConfig({
            mcpServers: {
                echo: {
                    command: 'node',
                    args: ['echo-server.mjs'],
                    env: { EXAMPLE_TOKEN: 'abc' },
                },
                minimal: { command: 'my-mcp-server' },
            },
        });

        expect(parsed.issues).toEqual([]);
        expect(parsed.servers).toEqual([
            {
                name: 'echo',
                command: 'node',
                args: ['echo-server.mjs'],
                env: { EXAMPLE_TOKEN: 'abc' },
            },
            { name: 'minimal', command: 'my-mcp-server', args: [], env: {} },
        ]);
    });

    it('没有 mcpServers 时是空配置（不报错、不连接）', () => {
        expect(parseMcpConfig({})).toEqual({ servers: [], issues: [] });
        expect(parseMcpConfig(undefined)).toEqual({ servers: [], issues: [] });
    });

    it('单条配置非法只产生告警说明并跳过，不影响其它 server', () => {
        const parsed = parseMcpConfig({
            mcpServers: {
                good: { command: 'node' },
                missingCommand: { args: ['x'] },
                badArgs: { command: 'node', args: [1] },
                badEnv: { command: 'node', env: { KEY: 1 } },
                notObject: 'nope',
            },
        });

        expect(parsed.servers.map((server) => server.name)).toEqual(['good']);
        expect(parsed.issues.map((issue) => issue.server)).toEqual([
            'missingCommand',
            'badArgs',
            'badEnv',
            'notObject',
        ]);
    });

    it('读 <home>/mcp.json：文件不存在是空配置；JSON 坏了给 issue 且不抛错', async () => {
        const home = tempHome();
        await expect(readMcpConfig(home)).resolves.toEqual({ servers: [], issues: [] });

        writeFileSync(join(home, 'mcp.json'), '{ not json');
        const broken = await readMcpConfig(home);
        expect(broken.servers).toEqual([]);
        expect(broken.issues).toHaveLength(1);
    });
});

describe('MCP 工具命名', () => {
    it('带 mcp__<server>__<tool> 前缀，非法字符替换为下划线', () => {
        expect(allocateMcpToolNames([{ server: 'files', tool: 'read_file' }])).toEqual([
            'mcp__files__read_file',
        ]);
        expect(allocateMcpToolNames([{ server: 'my server', tool: 'read.file' }])).toEqual([
            'mcp__my_server__read_file',
        ]);
    });

    it('净化后重名的工具仍各自唯一，且命名与输入顺序无关（可预期）', () => {
        const pairs = [
            { server: 'a.b', tool: 'run' },
            { server: 'a_b', tool: 'run' },
        ];
        const forward = allocateMcpToolNames(pairs);
        const reversed = allocateMcpToolNames([...pairs].reverse());

        expect(forward[0]).not.toBe(forward[1]);
        expect(forward).toEqual([reversed[1], reversed[0]]);
        for (const name of forward) {
            expect(name).toMatch(/^mcp__/);
            expect(name.length).toBeLessThanOrEqual(64);
        }
    });

    it('超长名字截断后仍以稳定后缀区分且不超过 64 字符', () => {
        const longServer = 'server_'.repeat(12);
        const longTool = 'tool_'.repeat(20);
        const [first] = allocateMcpToolNames([{ server: longServer, tool: longTool }]);
        const [second] = allocateMcpToolNames([{ server: longServer, tool: `${longTool}x` }]);

        expect(first).toBeDefined();
        expect(second).toBeDefined();
        expect(first).not.toBe(second);
        expect(first?.length).toBeLessThanOrEqual(64);
        expect(second?.length).toBeLessThanOrEqual(64);
    });
});

describe('MCP 工具合并与失败降级', () => {
    it('多个 server 的工具合并进 ToolSet：前缀防重名，工具定义的 execute 保留', async () => {
        const servers = [demoServer('alpha'), demoServer('beta')];
        const echoDef = {
            description: 'alpha echo',
            execute: async (input: unknown) => ({ echoed: input }),
        };
        const factory: McpClientFactory = async (server) =>
            server.name === 'alpha'
                ? fakeClient({ read: echoDef })
                : fakeClient({ read: { description: 'beta read' }, list: { description: 'beta list' } });
        const { log, warnings } = captureLog();
        const hub = new McpHub({ servers, log, createClient: factory });

        await hub.start();

        expect(warnings).toEqual([]);
        const tools = hub.tools();
        expect(Object.keys(tools).sort()).toEqual([
            'mcp__alpha__read',
            'mcp__beta__list',
            'mcp__beta__read',
        ]);
        expect(tools['mcp__alpha__read']).toBe(echoDef);
        await expect(tools['mcp__alpha__read']?.execute?.({ text: 'hi' }, {} as never)).resolves.toEqual({
            echoed: { text: 'hi' },
        });
    });

    it('连不上 / 拉工具报错只记 warn，其它 server 的工具照常可用，失败客户端被关闭', async () => {
        const servers = [demoServer('broken'), demoServer('bad-tools'), demoServer('good')];
        const goodState = { closed: false };
        const badToolsState = { closed: false };
        const factory: McpClientFactory = async (server) => {
            if (server.name === 'broken') throw new Error('spawn failed');
            if (server.name === 'bad-tools') {
                return {
                    tools: async () => {
                        throw new Error('tools/list failed');
                    },
                    close: async () => {
                        badToolsState.closed = true;
                    },
                };
            }
            return fakeClient({ ok: { description: 'good tool' } }, goodState);
        };
        const { log, warnings } = captureLog();
        const hub = new McpHub({ servers, log, createClient: factory });

        await expect(hub.start()).resolves.toBeUndefined();
        expect(Object.keys(hub.tools())).toEqual(['mcp__good__ok']);
        expect(warnings.map((item) => item.data?.['server'])).toEqual(['broken', 'bad-tools']);
        expect(warnings.every((item) => item.message.includes('MCP'))).toBe(true);
        expect(badToolsState.closed).toBe(true);

        await hub.close();
        expect(goodState.closed).toBe(true);
        expect(hub.tools()).toEqual({});
    });

    it('ready()：等后台连接完成才 resolve，之后 tools() 就是完整快照', async () => {
        let releaseTools!: () => void;
        const toolsGate = new Promise<void>((resolve) => {
            releaseTools = resolve;
        });
        const hub = new McpHub({
            servers: [{ name: 'slow', command: 'x', args: [], env: {} }],
            createClient: async () => ({
                tools: async () => {
                    await toolsGate;
                    return { echo: { description: 'echo' } };
                },
                close: async () => undefined,
            }),
        });

        void hub.start();
        let ready = false;
        const readyPromise = hub.ready().then(() => {
            ready = true;
        });
        await Promise.resolve();
        expect(ready).toBe(false);
        expect(hub.tools()).toEqual({});

        releaseTools();
        await readyPromise;
        expect(ready).toBe(true);
        expect(Object.keys(hub.tools())).toEqual(['mcp__slow__echo']);
    });

    it('createClient 永不 resolve：ready() 仍按超时 resolve，不堵死会话', async () => {
        const { log, warnings } = captureLog();
        const hub = new McpHub({
            servers: [{ name: 'hang', command: 'x', args: [], env: {} }],
            log,
            timeoutMs: 30,
            createClient: () => new Promise<McpClient>(() => undefined),
        });
        const startedAt = Date.now();
        await hub.start();
        await hub.ready();
        expect(Date.now() - startedAt).toBeLessThan(2000);
        expect(warnings.map((item) => item.data?.['server'])).toEqual(['hang']);
        expect(warnings[0]?.message).toContain('超时');
        expect(hub.tools()).toEqual({});
    });

    it('createClient 超时后才返回：迟到的客户端会被关闭，不泄漏', async () => {
        const state = { closed: false };
        const { log } = captureLog();
        const hub = new McpHub({
            servers: [{ name: 'late', command: 'x', args: [], env: {} }],
            log,
            timeoutMs: 20,
            createClient: async () => {
                await new Promise((resolve) => setTimeout(resolve, 40));
                return fakeClient({ echo: { description: 'echo' } }, state);
            },
        });
        await hub.start();
        await new Promise((resolve) => setTimeout(resolve, 80));
        expect(state.closed).toBe(true);
    });

    it('没有配置的 server 时不创建任何客户端', async () => {
        let called = 0;
        const hub = new McpHub({
            servers: [],
            createClient: async () => {
                called += 1;
                return fakeClient({});
            },
        });
        await hub.start();
        expect(called).toBe(0);
        expect(hub.tools()).toEqual({});
    });

    it('真实 @ai-sdk/mcp stdio 客户端：连接示例 echo server，工具可调用并在关闭时清理', async () => {
        const home = tempHome();
        const fixtureServer = join(home, 'mcp-echo-server.mjs');
        writeFileSync(fixtureServer, ECHO_SERVER_SOURCE);
        const { log, warnings } = captureLog();
        const hub = new McpHub({
            servers: [
                {
                    name: 'echo',
                    command: process.execPath,
                    args: [fixtureServer],
                    env: {},
                },
            ],
            log,
            timeoutMs: 5_000,
        });

        await hub.start();
        expect(warnings).toEqual([]);
        const tools = hub.tools();
        const echo = tools['mcp__echo__echo'];
        expect(echo).toBeDefined();
        const result = await echo?.execute?.({ text: 'hello' }, { toolCallId: 'call_1', messages: [] } as never);
        expect(result).toEqual({ content: [{ type: 'text', text: 'echo:hello' }], isError: false });

        await hub.close();
        expect(hub.tools()).toEqual({});
    });
});
