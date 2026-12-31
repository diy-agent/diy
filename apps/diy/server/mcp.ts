// server/mcp.ts —— 通用 MCP 客户端：`<home>/mcp.json` 的 mcpServers 配置 → ToolSet。
//
// 设计要点（Work #246）：
//   · 配置沿用 Claude Desktop 的 `mcpServers` 形状（每项 command / args / env）；文件落
//     `<home>/mcp.json`，与 `compact.json` / `retention.json` 同一套数据根配置模式。
//   · 连接用 `@ai-sdk/mcp` 的 `createMCPClient`（stdio transport 拉本地进程）。
//     每个 server 独立连接、独立失败：连不上 / 启动失败 / 拉工具报错只 warn 并跳过，
//     绝不阻断启动、对话或其它工具；没有 mcpServers 配置时一个客户端都不建。
//   · 工具名统一 `mcp__<server>__<tool>`，非法字符替换为 `_`；净化后撞名或超长时追加
//     基于「server + tool 原始名」的稳定哈希，命名与配置顺序 / 连接完成顺序无关。
//   · 生命周期由 `McpHub` 持有全部客户端，`close()` 逐个关闭清理（幂等）。

import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { createMCPClient } from '@ai-sdk/mcp';
import { StdioMCPTransport } from '@ai-sdk/mcp/mcp-stdio';
import type { ToolSet } from 'ai';

export const MCP_CONFIG_FILE = 'mcp.json';
export const MCP_TOOL_PREFIX = 'mcp__';
export const MAX_MCP_TOOL_NAME_LENGTH = 64;
export const DEFAULT_MCP_TIMEOUT_MS = 15_000;

export interface McpServerConfig {
    name: string;
    command: string;
    args: string[];
    env: Record<string, string>;
}

export interface McpConfigIssue {
    message: string;
    server?: string;
}

export interface McpConfig {
    servers: McpServerConfig[];
    issues: McpConfigIssue[];
}

export interface McpLog {
    warn(message: string, data?: Record<string, unknown>, error?: unknown): void;
}

export interface McpClient {
    tools(): Promise<Record<string, unknown>>;
    close(): Promise<void>;
}

export type McpClientFactory = (server: McpServerConfig) => Promise<McpClient>;

export interface McpHubOptions {
    servers: readonly McpServerConfig[];
    log?: McpLog;
    createClient?: McpClientFactory;
    timeoutMs?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function messageOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/**
 * 解析 mcpServers 配置（纯函数）。
 *
 * 文件/字段不合法不抛错：返回 `issues` 交给调用方 warn，合法条目照常参与连接。
 */
export function parseMcpConfig(raw: unknown): McpConfig {
    if (raw === undefined || raw === null) return { servers: [], issues: [] };
    if (!isRecord(raw)) return { servers: [], issues: [{ message: 'MCP 配置根必须是 JSON 对象' }] };

    const rawServers = raw['mcpServers'];
    if (rawServers === undefined) return { servers: [], issues: [] };
    if (!isRecord(rawServers)) {
        return { servers: [], issues: [{ message: 'mcpServers 必须是对象（server 名 → 配置）' }] };
    }

    const servers: McpServerConfig[] = [];
    const issues: McpConfigIssue[] = [];

    for (const [rawName, value] of Object.entries(rawServers)) {
        const name = rawName;
        if (name.trim() === '') {
            issues.push({ message: 'mcpServers 里的 server 名不能为空' });
            continue;
        }
        if (!isRecord(value)) {
            issues.push({ server: name, message: 'server 配置必须是对象' });
            continue;
        }
        const command = value['command'];
        if (typeof command !== 'string' || command.trim() === '') {
            issues.push({ server: name, message: '缺少非空字符串 command' });
            continue;
        }

        const rawArgs = value['args'];
        if (rawArgs !== undefined && (!Array.isArray(rawArgs) || rawArgs.some((arg) => typeof arg !== 'string'))) {
            issues.push({ server: name, message: 'args 必须是字符串数组' });
            continue;
        }
        const args = rawArgs === undefined ? [] : [...rawArgs];

        const rawEnv = value['env'];
        if (
            rawEnv !== undefined &&
            (!isRecord(rawEnv) || Object.values(rawEnv).some((envValue) => typeof envValue !== 'string'))
        ) {
            issues.push({ server: name, message: 'env 必须是「字符串 → 字符串」对象' });
            continue;
        }
        const env: Record<string, string> = {};
        if (isRecord(rawEnv)) {
            for (const [key, envValue] of Object.entries(rawEnv)) {
                if (typeof envValue === 'string') env[key] = envValue;
            }
        }

        servers.push({ name, command, args, env });
    }

    return { servers, issues };
}

/** 读 `<home>/mcp.json`：不存在 = 空配置；读失败 / JSON 坏了 = 一条 issue（不抛错） */
export async function readMcpConfig(home: string): Promise<McpConfig> {
    const path = join(home, MCP_CONFIG_FILE);
    let text: string;
    try {
        text = await readFile(path, 'utf8');
    } catch (error) {
        const code = isRecord(error) ? error['code'] : undefined;
        if (code === 'ENOENT') return { servers: [], issues: [] };
        return { servers: [], issues: [{ message: `读取 ${MCP_CONFIG_FILE} 失败：${messageOf(error)}` }] };
    }
    try {
        return parseMcpConfig(JSON.parse(text));
    } catch (error) {
        return { servers: [], issues: [{ message: `${MCP_CONFIG_FILE} 不是合法 JSON：${messageOf(error)}` }] };
    }
}

function sanitizeSegment(value: string): string {
    const cleaned = value.replace(/[^A-Za-z0-9_-]/g, '_');
    return cleaned === '' ? '_' : cleaned;
}

function hashOf(server: string, tool: string): string {
    return createHash('sha256').update(`${server}\u0000${tool}`).digest('hex').slice(0, 8);
}

function rawToolName(server: string, tool: string): string {
    return `${MCP_TOOL_PREFIX}${sanitizeSegment(server)}__${sanitizeSegment(tool)}`;
}

function withHashSuffix(base: string, hash: string): string {
    const suffix = `_${hash}`;
    const head = base.slice(0, Math.max(0, MAX_MCP_TOOL_NAME_LENGTH - suffix.length));
    return `${head}${suffix}`;
}

export interface McpToolRef {
    server: string;
    tool: string;
}

/**
 * 为一批 (server, tool) 分配稳定的工具名。
 *
 * 普通情况 = `mcp__<server>__<tool>`；净化后重名 / 超长时用「原始 server + tool」的哈希后缀，
 * 因此同一条目无论参与分配的顺序如何都得到同一个名字。
 */
export function allocateMcpToolNames(entries: readonly McpToolRef[]): string[] {
    const bases = entries.map(({ server, tool }) => {
        const raw = rawToolName(server, tool);
        return raw.length <= MAX_MCP_TOOL_NAME_LENGTH ? raw : withHashSuffix(raw, hashOf(server, tool));
    });

    const counts = new Map<string, number>();
    for (const base of bases) counts.set(base, (counts.get(base) ?? 0) + 1);

    const used = new Set<string>();
    return entries.map(({ server, tool }, index) => {
        const base = bases[index] ?? MCP_TOOL_PREFIX;
        let name = (counts.get(base) ?? 0) > 1 ? withHashSuffix(base, hashOf(server, tool)) : base;
        let salt = 0;
        while (used.has(name)) {
            salt += 1;
            const hash = createHash('sha256')
                .update(`${server}\u0000${tool}\u0000${String(salt)}`)
                .digest('hex')
                .slice(0, 8);
            name = withHashSuffix(base, hash);
        }
        used.add(name);
        return name;
    });
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return promise;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
            reject(new Error(message, { cause: { code: 'mcp/timeout' } }));
        }, timeoutMs);
    });
    return Promise.race([promise, timeout]).finally(() => {
        if (timer !== undefined) clearTimeout(timer);
    });
}

async function closeQuietly(client: McpClient): Promise<void> {
    try {
        await client.close();
    } catch {
        /* 清理失败的客户端不阻断其它客户端 / 主流程 */
    }
}

function defaultClientFactory(log: McpLog, timeoutMs: number): McpClientFactory {
    return async (server) => {
        const transport = new StdioMCPTransport({
            command: server.command,
            args: server.args,
            env: server.env,
        });
        const client = await createMCPClient({
            transport,
            clientName: 'diy',
            initializationOptions: { timeout: timeoutMs },
            onUncaughtError: (error) => {
                log.warn(`MCP server「${server.name}」异常：${messageOf(error)}`, { server: server.name }, error);
            },
        });
        return {
            tools: async () => (await client.tools()) as Record<string, unknown>,
            close: () => client.close(),
        };
    };
}

/**
 * 持有一组 MCP 客户端并维护合并后的 ToolSet。
 *
 * `start()` 并发连接所有 server，永不 reject（单个失败只告警）；`tools()` 读当前快照；
 * `close()` 关闭全部客户端并清空工具（幂等）。
 */
export class McpHub {
    private readonly servers: readonly McpServerConfig[];
    private readonly log: McpLog;
    private readonly createClient: McpClientFactory;
    private readonly timeoutMs: number;
    private readonly clients: Array<{ server: string; client: McpClient }> = [];
    private toolSet: ToolSet = {};
    private startPromise: Promise<void> | undefined;
    private closed = false;

    constructor(options: McpHubOptions) {
        this.servers = options.servers;
        this.log = options.log ?? { warn: () => undefined };
        this.timeoutMs =
            options.timeoutMs !== undefined && options.timeoutMs > 0 ? options.timeoutMs : DEFAULT_MCP_TIMEOUT_MS;
        this.createClient = options.createClient ?? defaultClientFactory(this.log, this.timeoutMs);
    }

    tools(): ToolSet {
        return this.toolSet;
    }

    start(): Promise<void> {
        if (this.startPromise === undefined) {
            this.startPromise = this.closed ? Promise.resolve() : this.runStart();
        }
        return this.startPromise;
    }

    /**
     * 工具快照就绪（连接完成或失败都算就绪）。
     *
     * 启动时连接放后台是为了不挡 boot；但会话第一次对齐工具前必须等它：
     * 否则会先把「没有 MCP」的集合写成 toolsHash，连接完成后再变成「新增 mcp__…」——
     * 每次重启都误报 tools-changed 并全清上下文。
     */
    ready(): Promise<void> {
        return this.start();
    }

    async close(): Promise<void> {
        if (this.closed) return;
        this.closed = true;
        this.toolSet = {};
        await this.closeClients();
    }

    private async closeClients(): Promise<void> {
        const entries = this.clients.splice(0, this.clients.length);
        await Promise.all(
            entries.map(async ({ server, client }) => {
                try {
                    await client.close();
                } catch (error) {
                    this.log.warn(
                        `关闭 MCP server「${server}」失败：${messageOf(error)}`,
                        { server },
                        error,
                    );
                }
            }),
        );
    }

    private async connectOne(
        server: McpServerConfig,
    ): Promise<{ server: string; tools: Record<string, unknown> } | undefined> {
        let client: McpClient | undefined;
        // 连接（initialize / 过程启动）也必须受同一个超时约束：以前只给 tools() 套了 timeout，
        // createClient 一旦挂死，start() / ready() 永不 resolve → waitForToolsReady 会把所有
        // bot 的 sessionOf 全堵死（比误报 tools-changed 更严重）。
        let finished = false;
        const created = this.createClient(server);
        // 超时后才 resolve 的 client 没人认领 → 等它回来时顺手关掉，不泄漏子进程
        void created.then(
            (late) => {
                if (finished) void closeQuietly(late);
            },
            () => undefined,
        );
        try {
            client = await withTimeout(
                created,
                this.timeoutMs,
                `连接 MCP server「${server.name}」超时（${String(this.timeoutMs)}ms）`,
            );
            finished = true;
            if (this.closed) {
                await closeQuietly(client);
                return undefined;
            }
            this.clients.push({ server: server.name, client });
            const tools = await withTimeout(
                client.tools(),
                this.timeoutMs,
                `拉取 MCP server「${server.name}」工具超时（${String(this.timeoutMs)}ms）`,
            );
            if (this.closed) return undefined;
            return { server: server.name, tools };
        } catch (error) {
            finished = true;
            if (client !== undefined) {
                const index = this.clients.findIndex((entry) => entry.client === client);
                if (index >= 0) this.clients.splice(index, 1);
                await closeQuietly(client);
            }
            this.log.warn(
                `MCP server「${server.name}」不可用：${messageOf(error)}`,
                { server: server.name },
                error,
            );
            return undefined;
        }
    }

    private async runStart(): Promise<void> {
        const settled = await Promise.all(this.servers.map((server) => this.connectOne(server)));
        if (this.closed) {
            await this.closeClients();
            return;
        }

        const loaded = settled
            .filter((item): item is { server: string; tools: Record<string, unknown> } => item !== undefined)
            .sort((a, b) => (a.server < b.server ? -1 : a.server > b.server ? 1 : 0));

        const items: Array<{ server: string; tool: string; def: unknown }> = [];
        for (const result of loaded) {
            for (const toolName of Object.keys(result.tools).sort()) {
                items.push({ server: result.server, tool: toolName, def: result.tools[toolName] });
            }
        }
        const names = allocateMcpToolNames(items.map(({ server, tool }) => ({ server, tool })));
        const tools: ToolSet = {};
        items.forEach((item, index) => {
            const name = names[index];
            if (name !== undefined) tools[name] = item.def as ToolSet[string];
        });
        this.toolSet = tools;
    }
}

/** 读 `<home>/mcp.json` 并建 hub（不自动连接；调用方决定何时 `start()`） */
export async function openMcpHub(options: {
    home: string;
    log?: McpLog;
    createClient?: McpClientFactory;
    timeoutMs?: number;
}): Promise<McpHub> {
    const config = await readMcpConfig(options.home);
    for (const issue of config.issues) {
        options.log?.warn(
            `MCP 配置无效：${issue.message}`,
            issue.server === undefined ? undefined : { server: issue.server },
        );
    }
    return new McpHub({
        servers: config.servers,
        ...(options.log === undefined ? {} : { log: options.log }),
        ...(options.createClient === undefined ? {} : { createClient: options.createClient }),
        ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    });
}
