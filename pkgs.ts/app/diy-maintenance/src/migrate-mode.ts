// migrate-mode.ts —— 「库还没迁完」时主 app 的形态。
//
// 为什么需要它（用户 2026-11-27 裁定：迁移页并进主 app 当路由，不再单开一个端口）：
//
//   `createDiyApp()` 一上手就 `openStore()`，而 `openStore()` 里迁移是**同步**跑的
//   （node:sqlite 的 DatabaseSync）。所以如果照常装配，页面还没渲染、迁移已经跑完了 ——
//   「/migrate 路由」就变成事后回顾。
//
// 于是进程起来先做一件很便宜的事：**只读**探一下库的版本（不打开 store、不改库）。
// 有待迁移就装配成这个「迁移态」app —— 只服务迁移页和三个接口；迁完再由入口换成真 app。
// 同一个端口、同一个 app，只是先站在门口。
//
// 迁移本身仍在**子进程**里跑：同步迁移会卡住事件循环，SSE 就推不出去了
// （这也是原来那套单独服务器 s 为什么 spawn worker，原因不变）。

import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { nodeChildEnv } from '@diy-agent/os';
import { openDb, type DbReader } from '@diy-agent/sqlite';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { tool, type LanguageModel } from 'ai';
import { z } from 'zod';

import {
    MIGRATION_STEPS,
    checksumDrift,
    migrationPlan,
    migrationVersion,
    missingMigrations,
    type MigrationPlanItem,
} from '@diy-agent/migration';

import {
    createAgentRuntime,
    createAgentRuntimeHandler,
    createFileModelStore,
    createSafeAgent,
    DEFAULT_HUMAN,
    type AgentContextSession,
    type AgentSkillProvider,
} from '@diy-agent/agent-runtime';
import { DEFAULT_BASH_TIMEOUT_MS, DEFAULT_RUN_CODE_TIMEOUT_MS, buildChatTools } from '@diy-agent/chat-tools';
import { defaultCodeRuntime } from '@diy-agent/code-runtime';
import { defaultModelKeyOf } from '@diy-agent/model-runtime';
import { createChatContext, skillCatalogOf } from '@diy-agent/entity-runtime/system-context';
import { skillLookupOf } from '@diy-agent/entity-runtime/skill-lookup';
import { builtinModelPricing } from '@diy-agent/llm-provider/cost';
import { builtinProviderStrategies } from '@diy-agent/llm-provider/strategies';
import { bridgeAgentRequest, customSkillDirsOf } from '@diy-agent/diy-runtime';
import { createPageA11yBridge, PAGE_COMMAND_TIMEOUT_MS } from '@diy-agent/diy-runtime';
import { createPageTools } from '@diy-agent/diy-runtime';

import type { DiyConfig } from '@diy-agent/diy-runtime';
import { MIGRATE_BOT, MIGRATE_BOT_TOOLS_HINT, createMigrateBot, migrateBotAvailability } from './migrate-bot';
import { createStaticHandler } from '@diy-agent/diy-runtime';

/** 这个库里还有没有要做的事（**只读**，不会改库） */
export interface MigrationProbe {
    /** 已记账多少条迁移（只数代码里认得的） */
    applied: number;
    /** 一共多少条 */
    total: number;
    /** 还有待迁移的项吗（**按版本表**：代码里有、库里没记账的 id） */
    pending: boolean;
    /** 还差哪几条（id）；pending 为 false 时是空数组 */
    missing: string[];
    /** 库里记了、代码里没有的 id（跑过别的分支留下的，不是待迁移） */
    unknown: string[];
    /** 跑过之后文件又被改了的迁移 id（Flyway 式 checksum；不是待迁移，只是改了不生效） */
    drift: string[];
}

/**
 * 只读探一下：库是什么版本、还差什么。
 *
 * 绝不能用 `openStore()` —— 那会当场把库改了，「先给用户看一眼再决定」就无从谈起。
 *
 * **判据是版本表，不是 `done()`**（2026-11-27 改）：
 * 以前写的是 `migrationPlan(db).some(item => !item.done)`。后果是「数据长得不像迁过了」也算待迁移，
 * 于是老库每次启动都落回迁移页，而点「开始迁移」又被 run() 跳过（已记账的不重跑）—— 人真卡死。
 * 两者分工：**版本表决定「要不要拦启动」，`done()` 只用于 run() 的基线判断。**
 */
export function probeMigration(dbPath: string): MigrationProbe {
    let db: DbReader | undefined;
    try {
        db = openDb(dbPath, { readOnly: true });
        const version = migrationVersion(db);
        const missing = missingMigrations(db);
        return {
            applied: version.applied,
            total: version.total,
            pending: missing.length > 0,
            missing,
            unknown: version.unknown,
            drift: checksumDrift(db).map((item) => item.id),
        };
    } catch {
        // 打不开（还没建库 / 权限不对）→ 交给真 app 去报错，这里不抢戏
        return { applied: 0, total: MIGRATION_STEPS.length, pending: false, missing: [], unknown: [], drift: [] };
    } finally {
        db?.close();
    }
}

/** 库比当前内容代码新（滚回旧内容后撞到新迁移记账）时的稳定错误码 */
export const DB_NEWER_ERROR_CODE = 'db-newer-than-content';

export interface NewerDatabaseError {
    code: typeof DB_NEWER_ERROR_CODE;
    message: string;
    unknown: string[];
}

/**
 * 库里的迁移记账比当前代码新（有当前代码不认识的迁移 id）时，返回可读错误；否则 null。
 *
 * 内容回滚只回 `current.json` 指针，而 SQLite 迁移**向前不可逆**：新内容启动时可能已经把库迁到更高版本；
 * 指针回滚到旧内容后，旧内容遇到不认识的迁移记录**不能静默继续跑**（会读写错表 / 丢数据），必须拒绝启动，
 * 并给出人看得懂的处理办法（升级到较新内容 / 从迁移前备份恢复）。
 */
export function newerDatabaseErrorOf(probe: Pick<MigrationProbe, 'unknown'>, home: string): NewerDatabaseError | null {
    if (probe.unknown.length === 0) return null;
    const unknown = [...probe.unknown];
    const shown =
        unknown.length > 6
            ? `${unknown.slice(0, 6).join(', ')} …（共 ${String(unknown.length)} 条）`
            : unknown.join(', ');
    const message = [
        `数据库比当前内容版本新：库里有当前代码不认识的迁移记录（${shown}）。`,
        '这通常发生在内容更新失败、指针回滚到旧版本之后 —— 新内容已经把数据库迁到更高版本，旧内容无法安全读写它。',
        '已拒绝启动，避免损坏数据。处理办法（二选一）：',
        '① 安装并启动较新的内容版本（支持这些迁移的版本）后重开；',
        `② 或从迁移前备份恢复数据库：先停实例，把 ${home}/migration/run/<最新批次>/ 里的 diy.db（及 -wal/-shm、sessions/）拷回 ${home}（数据根）。`,
    ].join('\n');
    return { code: DB_NEWER_ERROR_CODE, message, unknown };
}

/** 迁移 id → 静态标题（首屏不用读库就能列出「待迁移哪几条」） */
const TITLE_OF = new Map(MIGRATION_STEPS.map((step) => [step.id, step.title]));

/**
 * 迁移页首屏要的「便宜」状态（毫秒级，**不算计划**）。
 *
 * 为什么不在这里算 `plan`（2026-12-11）：
 * `migrationPlan(…, { only: 'all', withDone: true })` 在 321MB 库上要 3.4s，
 * 25 条 pending 的库上 7.3s —— 而它是在 `listen()` 之前跑的，端口在这段时间根本没开
 * （用户看到的就是「进不去」）。首屏真正需要的只是「版本 + 还差哪几条」，
 * 这两样一次 `SELECT id FROM migration_history` 就够；计划详情由 `planLater()` 后台补。
 */
function cheapStateOf(probe: MigrationProbe): Record<string, unknown> {
    return {
        mode: 'migrate',
        version: { applied: probe.applied, total: probe.total, unknown: probe.unknown },
        // 只差哪几条（id + 静态 title）—— 页面靠它渲染「本次 N 项」
        missing: probe.missing.map((id) => ({ id, title: TITLE_OF.get(id) ?? id })),
        steps: MIGRATION_STEPS,
        // 指纹对不上 = 迁移跑过之后文件被改过（已迁的库不会重放它，改了等于没改）
        drift: probe.drift.map((id) => ({ id })),
        // 计划详情：null = 后台还没算完（页面据此显示「正在读取…」）
        plan: null,
        planPending: probe.missing.length > 0,
    };
}

function nonEmpty(value: string | undefined): string | undefined {
    return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

function json(res: ServerResponse, status: number, body: unknown): void {
    const text = JSON.stringify(body);
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(text);
}

/** 读一个小 JSON 请求体（超过 64KB 直接拒：迁移页的一句话没道理那么大） */
async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
        const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer);
        size += buffer.length;
        if (size > 64 * 1024) throw new Error('请求体过大', { cause: { code: 'rpc/body-too-large' } });
        chunks.push(buffer);
    }
    const text = Buffer.concat(chunks).toString('utf8').trim();
    if (text === '') return {};
    try {
        const parsed = JSON.parse(text) as unknown;
        return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {};
    } catch {
        return {};
    }
}

const WORKER_TS = join(import.meta.dirname, 'migrate-worker.ts');
const ENTRY_MJS = join(import.meta.dirname, 'index.mjs');

/** 往上找 `node_modules/.bin/tsx`（开发时它在仓根；不要在产物目录里假设相对深度） */
function resolveTsx(start: string): string {
    let dir = start;
    for (let depth = 0; depth < 6; depth += 1) {
        const candidate = join(dir, 'node_modules/.bin/tsx');
        // sync-io-ok: 只在「点开始迁移」那一下 spawn 前探一次路径，不在请求/事件流热路径上
        if (existsSync(candidate)) return candidate;
        const parent = dirname(dir);
        if (parent === dir) break;
        dir = parent;
    }
    return join(start, 'node_modules/.bin/tsx');
}

/**
 * 起迁移子进程。
 *
 * 两种形态（见 ./migrate-worker.ts 文件头）：
 *  - 源码态：旁边有 `migrate-worker.ts` → `tsx` 跑它（dev / staging 从源码起）；
 *  - 产物态：只有 `index.mjs` → `node index.mjs --migrate-worker <db>`。
 *
 * 以前只写死了第一种，发布版里 tsx 与 .ts 都不存在 → spawn ENOENT，
 * 而页面那一下正等着进度，人看到的是「点了没反应」（2026-11-27 实测）。
 */
function spawnWorker(dbPath: string): ChildProcess {
    // sync-io-ok: 同上 —— 一次性决定「源码态用 tsx 还是产物态用 node」，紧随其后就 spawn
    if (existsSync(WORKER_TS)) {
        return spawn(resolveTsx(import.meta.dirname), [WORKER_TS, dbPath], {
            cwd: import.meta.dirname,
            env: process.env,
        });
    }
    // Electron 里 process.execPath 是 Electron 本体，要显式降级成 node 语义（环境事实在 @diy-agent/os）
    const env = nodeChildEnv(process.env);
    return spawn(process.execPath, [ENTRY_MJS, '--migrate-worker', dbPath], { cwd: import.meta.dirname, env });
}

/**
 * 「迁移态」app：只服务迁移页与它的三个接口。
 *
 * @param onDone 迁移子进程正常结束回调 —— 入口在这里换成真 app（同一个 server，不换端口）
 */
export async function createMigrateModeApp(opts: {
    config: DiyConfig;
    port: () => number | null;
    onDone: () => Promise<void>;
    /** `/api/info` 的回包：外层靠它判「这个端口是不是我的实例」，迁移态也得答 */
    info: () => unknown;
    /** 入口已经只读探过一次（`probeMigration`）—— 直接复用，别在这里再开库算一遍 */
    probe: MigrationProbe;
    /** 测试注入：临时 bot 的模型实例（缺省走 model-runtime 按数据根的模型配置） */
    botModel?: LanguageModel;
    /** 构建后立即自动开始迁移（缺省 true：**不点按钮**，u58） */
    autoStart?: boolean;
    /** 迁移子进程失败后自动重试次数（缺省 2；不含首次） */
    autoRetries?: number;
    /** 自动重试退避基数（毫秒，缺省 600；测试注入） */
    retryDelayMs?: number;
    /** 测试注入：替代 spawnWorker（避免真起子进程） */
    spawn?: (dbPath: string) => ChildProcess;
}): Promise<{
    handle: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
    close: () => void;
}> {
    const dbPath = opts.config.dbPath;
    const serveStatic = await createStaticHandler(opts.config.webDir ?? undefined);
    const clients = new Set<ServerResponse>();
    let running = false;
    /** 子进程已经跑完（exit 0）：库是迁好的，只是真 app 还在装配 */
    let finished = false;
    /** 已关闭（换真 app 后旧 migrator 的收尾）：不再自动重试 / 广播 */
    let closed = false;
    /** 已尝试次数（首次 = 1）与上限（首次 + autoRetries） */
    let attempt = 0;
    const autoRetries = Math.max(0, opts.autoRetries ?? 2);
    const maxAttempts = 1 + autoRetries;
    const retryDelayMs = opts.retryDelayMs ?? 600;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    /** 最近一次尝试的事件（SSE 后连的客户端先补发，热刷新 / 重开不丢进度） */
    const history: unknown[] = [];
    const HISTORY_MAX = 400;
    const frameOf = (payload: unknown): string => `data: ${JSON.stringify(payload)}\n\n`;
    /** 真 app 已装配完成（`onDone` 之后）—— 此后 `/api/migrate/state` 由真 app 回答 */
    let swapped = false;
    /**
     * 迁移跑完那一刻的定态（迁完后现读一次，之后不再开库）。
     *
     * 为什么不再每次现读：换 app 可能要几十秒（大库 seed 几秒到几十秒），页面在此期间
     * 每 400ms 问一次状态 —— 每次都 readOnly 开 147MB 的库，纯属白耗，还会跟装配期的写抢锁。
     */
    let finalSnapshot: Record<string, unknown> | null = null;
    /**
     * 迁移开始前拍一张状态快照（**便宜的那份**：版本 + 缺哪几条，不算计划）。
     *
     * 迁移**在跑**时不再开库回答状态：每次 `readOnly` 开会与子进程的写事务抢锁，
     * 把几百毫秒的迁移拖成「看不出进展」（2026-11-27 e2e 实测：300ms 轮询 → 卡在 8/18）。
     * 跑的时候计划本来就在变（进度走 SSE），页面要的数据是「开始前的计划 + 进度事件」。
     */
    const snapshot: Record<string, unknown> = cheapStateOf(opts.probe);
    snapshot['autoStart'] = opts.autoStart !== false;
    snapshot['attempt'] = 0;
    snapshot['maxAttempts'] = maxAttempts;

    /** 计划详情缓存：null = 还没算过 */
    let planCache: MigrationPlanItem[] | null = null;
    /** 正在算（同步计算期间再进来的请求不能重算） */
    let planRunning = false;

    /**
     * 算计划详情（**惰性**：页面明确要看详情时才调，启动与首屏都不碰它）。
     *
     * 为什么不再「后台自动算一遍」（2026-12-11 实测）：`migrationPlan` 对 25 条 pending
     * 的库要 6~7s，而 `node:sqlite` 是同步 API —— 放进 `setImmediate` 虽然不挡 `listen()`，
     * 但这段同步查询会把**整个事件循环**卡住（首屏请求恰好落在这段时间就只能干等）。
     * 计划详情不是启动必需的信息：首屏已经有「版本 + 缺哪几条」，「要做什么」连点开才看。
     */
    const computePlan = (): void => {
        if (planRunning || planCache !== null || running || opts.probe.missing.length === 0) return;
        planRunning = true;
        setImmediate(() => {
            try {
                if (running) {
                    // 子进程要写库，只读连接会和它抢锁；进度本来就以步骤事件为准
                    snapshot.planPending = false;
                    return;
                }
                const db = openDb(dbPath, { readOnly: true });
                try {
                    planCache = migrationPlan(db, { only: opts.probe.missing, withDone: false });
                    snapshot.plan = planCache;
                    snapshot.planPending = false;
                    broadcast({ kind: 'plan', items: planCache });
                } finally {
                    db.close();
                }
            } catch (error) {
                snapshot.planPending = false;
                // 算不出来不拦路：首屏的「版本 + 缺哪几条」已经够用，页面会显示没有详情
                broadcast({
                    kind: 'log',
                    text: `计划详情没算出来：${error instanceof Error ? error.message : String(error)}`,
                });
            } finally {
                planRunning = false;
            }
        });
    };

    const broadcast = (payload: unknown): void => {
        if (closed) return;
        history.push(payload);
        if (history.length > HISTORY_MAX) history.splice(0, history.length - HISTORY_MAX);
        const frame = frameOf(payload);
        for (const client of clients) {
            try {
                client.write(frame);
            } catch {
                clients.delete(client);
            }
        }
    };

    /** 失败后的自动重试（有限次）；返回是否已安排 */
    const scheduleRetry = (reason: string): boolean => {
        if (closed || attempt >= maxAttempts) return false;
        const delay = retryDelayMs * attempt;
        broadcast({
            kind: 'retrying',
            attempt,
            maxAttempts,
            delayMs: delay,
            reason,
        });
        retryTimer = setTimeout(() => {
            retryTimer = undefined;
            start();
        }, delay);
        return true;
    };

    /** 开始（或重试）一次迁移；已在跑 / 已成功 / 已关闭时返回 false（幂等） */
    const start = (): boolean => {
        if (closed || running || finished) return false;
        running = true;
        attempt += 1;
        snapshot['attempt'] = attempt;
        // 一旦开始执行，计划详情就定形了（子进程要写库，只读连接不能再摸它）
        snapshot.planPending = false;
        // 每次尝试的进度从零开始（重试时不要回放上一次的错误/旧步骤）
        history.length = 0;
        broadcast({ kind: 'started', at: Date.now(), attempt, maxAttempts });
        // 子进程怎么起看形态（源码 / 产物），逻辑见 spawnWorker（可被测试注入）
        const child = (opts.spawn ?? spawnWorker)(dbPath);

        let buffered = '';
        child.stdout?.setEncoding('utf8');
        child.stdout?.on('data', (chunk: string) => {
            buffered += chunk;
            let index = buffered.indexOf('\n');
            while (index >= 0) {
                const line = buffered.slice(0, index);
                buffered = buffered.slice(index + 1);
                index = buffered.indexOf('\n');
                if (!line.startsWith('@@')) {
                    if (line.trim() !== '') broadcast({ kind: 'log', text: line });
                    continue;
                }
                try {
                    broadcast(JSON.parse(line.slice(2)) as unknown);
                } catch {
                    broadcast({ kind: 'log', text: line });
                }
            }
        });
        child.stderr?.setEncoding('utf8');
        child.stderr?.on('data', (chunk: string) => broadcast({ kind: 'stderr', text: chunk }));
        // spawn 失败不能把进程打死 —— 那正是人盯着页面的时候，要变成页面上的一行红字（并自动重试）
        let errorHandled = false;
        child.on('error', (error: Error) => {
            if (closed || errorHandled) return;
            errorHandled = true;
            running = false;
            broadcast({ kind: 'error', message: `起不了迁移进程：${error.message}` });
            scheduleRetry(`起不了迁移进程：${error.message}`);
        });
        child.on('close', (code) => {
            if (closed || errorHandled) return;
            running = false;
            if (code !== 0) {
                broadcast({ kind: 'closed', code });
                scheduleRetry(`迁移进程退出码 ${String(code)}`);
                return;
            }
            finished = true;
            // 迁完那一下重读一次版本表（毫秒级）—— 之后所有轮询都读它，不再开库
            // 与迁前 snapshot 同口径：autoStart / attempt / maxAttempts 这几个状态字段也要带上
            // （小库毫秒级迁完 → 首次轮询落在 finalSnapshot 上，缺了 autoStart e2e 判失败）
            finalSnapshot = {
                ...cheapStateOf(probeMigration(dbPath)),
                switching: true,
                autoStart: opts.autoStart !== false,
                attempt,
                maxAttempts,
            };
            broadcast({ kind: 'closed', code });
            // 迁完了：入口去装配真 app（大库要几秒），然后把这一页的客户端都叫去刷新。
            // 这段时间 `/api/migrate/state` 仍由这里回答 —— 所以必须明确报 `switching`，
            // 否则页面会在「已经迁完」和「还没换好」之间反复刷新（2026-11-29 实测）。
            void opts
                .onDone()
                .then(() => {
                    swapped = true;
                    broadcast({ kind: 'ready', url: '/' });
                })
                .catch((error: unknown) => {
                    broadcast({
                        kind: 'error',
                        message: `迁移已完成，但装配主界面失败：${error instanceof Error ? error.message : String(error)}`,
                    });
                });
        });
        return true;
    };

    // ── 临时内存 bot（2026-12-14 用户澄清的「迁移阶段的 Bot 组件」）────────────
    // 只依赖 model-runtime + agent 核心；库不开（连 sqlite 都不碰）。工具由**本宿主**注入：
    //   · migrate_state —— 查：版本 / 待迁移项 / 是否在跑
    //   · migrate_start —— 决定：开始迁移（等同点「开始迁移」按钮）
    // 注意它的状态来自**本闭包**（snapshot / running / finished），不是现查库。
    const botAvailability: { available: boolean; reason?: string } =
        opts.botModel === undefined ? migrateBotAvailability() : { available: true };
    /** 页面可访问性桥：浏览器侧 usePageBridge 长轮询，按需取当前页面 aria 快照（给 read_page / run_code） */
    const pageBridge = createPageA11yBridge();
    const migrateTools = {
        migrate_state: tool({
            description: '读当前迁移状态（只读）：库版本 / 待迁移项 / 是否在跑 / 进度',
            inputSchema: z.object({}),
            execute: async () => ({
                version: snapshot['version'] ?? null,
                missing:
                    (snapshot['missing'] as Array<{ id: string; title: string }> | undefined) ??
                    opts.probe.missing.map((id) => ({ id, title: TITLE_OF.get(id) ?? id })),
                running,
                finished,
                switching: finished && !swapped,
                planReady: planCache !== null,
            }),
        }),
        migrate_start: tool({
            description: '开始执行数据迁移（等同点页面上的「开始迁移」按钮）。只在用户明确要求时调用。',
            inputSchema: z.object({}),
            execute: async () => {
                if (running) return { ok: false, message: '迁移已经在跑了' };
                if (finished) return { ok: false, message: '迁移已经跑完，正在打开主界面' };
                if (opts.probe.missing.length === 0) return { ok: false, message: '这个库没有待迁移项' };
                start();
                return { ok: true, message: '已开始迁移 —— 进度看页面上的步骤列表' };
            },
        }),
        // 页面工具（read_page / guide_page / act_page）走共享工厂 —— 与主 app 的页面助手同一份
        ...createPageTools(pageBridge),
    };
    const migrateContext = (): string => {
        const version = snapshot['version'] as { applied: number; total: number } | undefined;
        const missing = (snapshot['missing'] as Array<{ id: string; title: string }> | undefined) ?? [];
        return [
            '当前处于「数据迁移态」：主程序未启动，页面上只有迁移屏和这个临时对话。',
            ...(version === undefined ? [] : [`库版本 ${String(version.applied)} / ${String(version.total)}。`]),
            missing.length > 0
                ? `待迁移 ${String(missing.length)} 项：\n` +
                  missing.map((item) => `- ${item.id}：${item.title}`).join('\n')
                : '没有待迁移项。',
            ...(running ? ['迁移正在跑（进度在页面的步骤列表上）。'] : []),
            ...(finished ? ['迁移已跑完，正在装配主界面（页面会自动刷新）。'] : []),
        ].join('\n');
    };
    const pricing = builtinModelPricing();
    const providerStrategies = builtinProviderStrategies();
    const bot = createMigrateBot({
        pricing,
        providerStrategies,
        ...(opts.botModel === undefined ? {} : { model: opts.botModel }),
        tools: migrateTools,
        context: migrateContext,
    });
    // ── 迁移页助手（agent-runtime，安全模式 + 内存 store）────────────────────
    // 用户口径（2026-12-21，##162）：**内存版本即可** —— 除模型配置读文件（model.yaml）外，
    // 会话 / 上下文 / 技能 / 工具一律内存，不落盘、不开 sqlite（不碰任何 file / db repo）。
    // 「尽量和主 app 一致」＝ 同一份模型配置（defaultModel + 模型目录）、同一套规则上下文
    // （createChatContext：AGENTS.md 链 / 知识库索引 / skills 索引 / identity / dirs）、
    // 同一套通用工具（buildChatTools：read / write / edit / bash + skill）。
    // 不装依赖 DB 的工具（journal / workitem_* / batch / run_code / post_message / ask）——
    // 迁移态主程序没起、库还没迁完，那些工具一个都不可用。
    const migrateCwd = nonEmpty(opts.config.workDir) ?? nonEmpty(opts.config.home) ?? dirname(opts.config.dbPath);
    const migrateAppHome = nonEmpty(opts.config.home) ?? migrateCwd;
    const skillsRoot = join(homedir(), '.agents');
    const customDirs = customSkillDirsOf(migrateCwd);
    const skillCatalog = skillCatalogOf(migrateCwd, skillsRoot, customDirs);
    const skillLookup = skillLookupOf(skillCatalog);
    const skillProvider: AgentSkillProvider = {
        list: () =>
            skillCatalog
                .list()
                .filter((item) => item.invocation.modelInvocable)
                .map((item) => ({
                    name: item.name,
                    desc: item.desc,
                    source: item.source,
                    path: item.path,
                    userInvocable: item.invocation.userInvocable,
                })),
        load: (name) => {
            const hit = skillLookup.find(name);
            if (hit === null) return undefined;
            return { name: hit.name, desc: hit.desc, path: hit.location, content: hit.content };
        },
    };
    /** 主 app 同款通用工具（read / write / edit / bash）；`skill` 工具由 safe-agent 的 skills 给 */
    const migrateFileTools = buildChatTools({
        cwd: migrateCwd,
        ...(opts.config.tools === 'files' ? { shell: false } : {}),
        bashTimeoutMs: opts.config.bashTimeoutMs ?? DEFAULT_BASH_TIMEOUT_MS,
        // 代码工具（同主 app 的 run_code，但迁移态没有 DB / RPC 面）：只挂一个迷你 API：
        //   api.migrate.state()  —— 迁移状态（内存闭包里的那一份）
        //   api.page.snapshot()  —— 当前页面可访问性快照（同 read_page 的来源）
        code: {
            runtime: defaultCodeRuntime,
            timeoutMs: DEFAULT_RUN_CODE_TIMEOUT_MS,
            api: {
                migrate: {
                    state: async () => ({
                        version: snapshot['version'] ?? null,
                        missing: (snapshot['missing'] as Array<{ id: string; title: string }> | undefined) ?? [],
                        running,
                        finished,
                    }),
                },
                page: { snapshot: async () => ({ snapshot: await pageBridge.snapshot(PAGE_COMMAND_TIMEOUT_MS) }) },
            },
            apiHelp: [
                {
                    path: 'migrate.state',
                    desc: '读迁移状态（只读）：库版本 / 待迁移项 / 是否在跑 / 是否跑完',
                    mode: 'unary',
                    sig: '{}',
                    ret: '{ version, missing, running, finished }',
                },
                {
                    path: 'page.snapshot',
                    desc: '读当前页面可访问性快照（Sightline a11y 大纲：role / 名称 / 状态 / [ref=eN]）',
                    mode: 'unary',
                    sig: '{}',
                    ret: '{ snapshot: string }',
                },
            ],
        },
    });
    const runtimeTools = { ...migrateFileTools, ...migrateTools };
    /** 结构化上下文会话：与主 app 的 createChatContext 同一实现（按 threadId 一份，全内存） */
    const migrateContextSessions = new Map<string, AgentContextSession>();
    const migrateContextOf = (threadId: string): AgentContextSession => {
        let session = migrateContextSessions.get(threadId);
        if (session === undefined) {
            const chat = createChatContext({
                spec: { id: 'migrate', type: 'migrate', data: { title: MIGRATE_BOT.name } },
                cwd: migrateCwd,
                home: migrateAppHome,
                skillsRoot,
                ...(customDirs.length === 0 ? {} : { customDirs }),
                ...(opts.config.repoRoot === undefined || opts.config.repoRoot === null
                    ? {}
                    : { dirs: { project: opts.config.repoRoot } }),
                identity: () => ({ name: MIGRATE_BOT.name, persona: MIGRATE_BOT.persona }),
            });
            session = {
                system: () => chat.open().system,
                step: () => chat.step().user,
                commit: () => chat.commit(),
                reset: () => chat.reset(),
                snapshot: () => {
                    const snap = chat.snapshot;
                    return snap === null ? undefined : { ...snap.tree.values };
                },
            };
            migrateContextSessions.set(threadId, session);
        }
        return session;
    };
    // 迁移页的助手也走公开的 @diy-agent/agent-runtime（安全模式 + 内存 store）：
    //   GET  /api/migrate/agent/snapshot?threadId=…   POST /api/migrate/agent/command → NDJSON 流
    const agentRuntime = createAgentRuntime({
        agents: {
            default: createSafeAgent({
                human: DEFAULT_HUMAN,
                bot: MIGRATE_BOT,
                pricing,
                providerStrategies,
                ...(opts.botModel === undefined ? {} : { model: opts.botModel }),
                tools: runtimeTools,
                toolsHint: MIGRATE_BOT_TOOLS_HINT,
                context: migrateContext,
                skills: skillProvider,
                contextSession: migrateContextOf,
            }),
        },
        // 模型目录走主 app 同一份文件（model.yaml / DIY_MODEL_CONFIG）；只读
        modelStore: createFileModelStore(),
        // 缺省模型键进快照：客户端在 modelKey 为空时据此显示缺省模型名与 effort 档位
        ...(defaultModelKeyOf() === undefined ? {} : { defaultModelKey: defaultModelKeyOf() }),
        skills: skillProvider,
        context: (threadId) => {
            const vars = migrateContextOf(threadId).snapshot();
            return vars === undefined ? {} : { vars };
        },
    });
    const agentHandler = createAgentRuntimeHandler({ runtime: agentRuntime, basePath: '/api/migrate/agent' });
    /** 一轮对话是否在跑（一次只答一句：并发进来直接拒） */
    let botBusy = false;

    const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
        const url = new URL(req.url ?? '/', 'http://localhost');
        try {
            // `/api/info` 必须照常答：外层靠它判「这个端口是不是我的实例」
            if (req.method === 'GET' && url.pathname === '/api/info') {
                json(res, 200, opts.info());
                return;
            }

            if (url.pathname === '/api/migrate/state') {
                // **任何时刻都不在这里开库**（2026-12-11）：
                //  · 跑的时候开库会和子进程的写事务抢锁（2026-11-27 实测：300ms 轮询 → 卡在 8/18）；
                //  · 不跑的时候现算全量计划要 3.4s（321MB 库），同步 SQL 直接把事件循环卡死 ——
                //    页面就停在「读取库状态…」（用户报的「进不去」）；
                //  · 迁移刚结束那一下单独拍过 `finalSnapshot`，版本表已经重读过，不会回显「待迁移」。
                const body = running
                    ? { ...snapshot, running: true, switching: false }
                    : (finalSnapshot ?? { ...snapshot, switching: finished && !swapped });
                json(res, 200, body);
                return;
            }
            // 计划详情按需算（惰性）：页面展开「要做什么」时才来拿。
            // 首次回 202 + pending，算完写缓存并通过 SSE 推 `kind=plan`；
            // 同步计算期间事件循环会被占住，所以**不能**在启动路径上做。
            if (url.pathname === '/api/migrate/plan' && req.method === 'GET') {
                if (planCache !== null) {
                    json(res, 200, { items: planCache });
                    return;
                }
                if (running) {
                    json(res, 200, { items: null, reason: 'migrating' });
                    return;
                }
                computePlan();
                json(res, 202, { items: null, pending: true });
                return;
            }
            if (url.pathname === '/api/migrate/events') {
                res.writeHead(200, {
                    'content-type': 'text/event-stream; charset=utf-8',
                    'cache-control': 'no-store',
                    connection: 'keep-alive',
                });
                res.write(': connected\n\n');
                // 先补发本次尝试已发生的事件（页面刷新 / 后连上也能看到进度）
                for (const payload of history) res.write(frameOf(payload));
                clients.add(res);
                req.on('close', () => clients.delete(res));
                return;
            }
            if (url.pathname === '/api/migrate/start' && req.method === 'POST') {
                // 幂等：已在跑 / 已成功 → 不报错（UI 连上流就会 POST，不要因此看到红字）
                const started = start();
                json(res, 202, { ok: true, started, running });
                return;
            }
            // ── 页面桥（服务端 ↔ 迁移屏浏览器）：长轮询领命令 / 回传结果 ────
            if (url.pathname === '/api/migrate/page/poll' && req.method === 'GET') {
                const asked = Number(url.searchParams.get('timeoutMs') ?? 10_000);
                const timeoutMs = Number.isFinite(asked) ? Math.min(Math.max(asked, 0), 20_000) : 10_000;
                // caps：页面自报能处理的命令（snapshot / guide / act）——没报的旧页面不领任何命令，不会抢走不认识的
                const caps = (url.searchParams.get('caps') ?? '')
                    .split(',')
                    .map((item) => item.trim())
                    .filter((item) => item !== '');
                // 多标签页：只给前台可见的标签页发命令
                const tabId = url.searchParams.get('tabId') ?? undefined;
                const visibleParam = url.searchParams.get('visible');
                const focusedParam = url.searchParams.get('focused');
                // 页面断开（刷新 / 关页 / StrictMode 重跑 effect abort 旧 fetch）→ 立刻把 waiter 摘掉
                const pollAbort = new AbortController();
                res.on('close', () => {
                    if (!res.writableEnded) pollAbort.abort();
                });
                const command = await pageBridge.poll(timeoutMs, caps, {
                    ...(tabId === undefined ? {} : { tabId }),
                    ...(visibleParam === null ? {} : { visible: visibleParam === '1' }),
                    ...(focusedParam === null ? {} : { focused: focusedParam === '1' }),
                    signal: pollAbort.signal,
                });
                if (command === null) {
                    res.writeHead(204, { 'cache-control': 'no-store' });
                    res.end();
                    return;
                }
                json(res, 200, { requestId: command.id, method: command.method, params: command.params });
                return;
            }
            if (url.pathname === '/api/migrate/page/reply' && req.method === 'POST') {
                const body = (await readJson(req)) as Record<string, unknown>;
                const requestId = typeof body['requestId'] === 'string' ? body['requestId'] : '';
                if (requestId === '') {
                    json(res, 400, { error: '缺 requestId' });
                    return;
                }
                const error = typeof body['error'] === 'string' ? body['error'] : undefined;
                const accepted = pageBridge.reply({
                    requestId,
                    ...(body['result'] === undefined ? {} : { result: body['result'] }),
                    ...(error === undefined ? {} : { error }),
                });
                json(res, accepted ? 200 : 404, { ok: accepted });
                return;
            }
            // ── 迁移页助手（@diy-agent/agent-runtime 的 handler，桥接 node http）────
            if (url.pathname === '/api/migrate/agent' || url.pathname.startsWith('/api/migrate/agent/')) {
                await bridgeAgentRequest(req, res, agentHandler);
                return;
            }
            // ── 临时内存 bot 的两个接口（旧接口，保留兼容）───────────────────
            if (url.pathname === '/api/migrate/bot' && req.method === 'GET') {
                json(res, 200, {
                    available: botAvailability.available,
                    ...(botAvailability.reason === undefined ? {} : { reason: botAvailability.reason }),
                    turns: bot.turns,
                    busy: botBusy,
                });
                return;
            }
            if (url.pathname === '/api/migrate/chat' && req.method === 'POST') {
                if (!botAvailability.available) {
                    json(res, 503, { error: botAvailability.reason ?? '模型不可用' });
                    return;
                }
                if (botBusy) {
                    json(res, 409, { error: '上一句还在回答' });
                    return;
                }
                const body = await readJson(req);
                const text = typeof body['text'] === 'string' ? body['text'] : '';
                if (text.trim() === '') {
                    json(res, 400, { error: '说点什么' });
                    return;
                }
                botBusy = true;
                try {
                    const reply = await bot.say(text, new AbortController().signal);
                    if (reply.failed === undefined) {
                        json(res, 200, { reply: reply.text, turns: bot.turns });
                    } else {
                        json(res, 502, { error: reply.failed, reply: reply.text, turns: bot.turns });
                    }
                } finally {
                    botBusy = false;
                }
                return;
            }
            // 其余 API 一律拒：库还没迁完，读什么都是错的
            if (url.pathname.startsWith('/api')) {
                json(res, 503, { error: '库还没迁移完', mode: 'migrate' });
                return;
            }
            // 页面本体照常由 SPA 产物提供；UI 看到 mode=migrate 就渲染迁移屏
            if (req.method === 'GET' && serveStatic !== undefined) {
                if (await serveStatic(url.pathname, res)) return;
            }
            json(res, 404, { error: `unknown ${req.method ?? '?'} ${url.pathname}` });
        } catch (error) {
            json(res, 500, { error: error instanceof Error ? error.message : String(error) });
        }
    };

    // 自动开始（u58）：有待迁移项就直接起迁移子进程，不等用户点「开始迁移」
    if (opts.autoStart !== false && opts.probe.missing.length > 0) {
        start();
    }

    return {
        handle,
        close: (): void => {
            closed = true;
            if (retryTimer !== undefined) {
                clearTimeout(retryTimer);
                retryTimer = undefined;
            }
            for (const client of clients) {
                try {
                    client.end();
                } catch {
                    /* 已经断了 */
                }
            }
            clients.clear();
        },
    };
}
