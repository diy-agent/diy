// 受管外部服务（##63 / ##71）：登记、启停、看状态、自愈。
//
// 位置（##71）：**这是 pkgs.ts 里的一份能力，不是 app 的一部分**。它不认识 diy2：
//   · 不 import 任何 `apps/*`；
//   · 日志靠**注入**（`setServiceLogger`）—— 谁用它谁把自己的句柄给进来；
//   · 路径全靠 `deviceHome` 参数（设备级，一台机器一份）。
//
// 为什么放在**应用进程**里而不是 sha.sh：用户 2026-12-12 的要求是「dev 开，服务就开」。
// 而「谁在跑 / 端口被谁占着 / 健康了没有」这三件事只能有一份判据 —— 脚本里再算一遍就是
// 第二份真相，端口检测、pid 存活、健康探测三处迟早给出不同答案（这在 diy 里已经踩过：
// `app.port` 是「上次用的端口」而不是存活证据）。
//
// 口径（与实例注册表同一套思路，见 ./registry.ts）：
//   · **登记**在磁盘上，人能直接改：`<deviceHome>/services/<name>/service.json`；
//   · **运行态**不存真源，每次从「pid 活着 + 端口在听 + 健康接口」现算，只把「上次怎么退的」
//     写进 `<run>/state.json`（failed 的原因得留住，否则进程一没就什么都说不出来）；
//   · 服务是**守护进程**（detached + 独立进程组）：dev 退了它继续跑 —— 崩溃监控在 dev
//     停掉之后仍然要收东西；要停就 `diy2 service stop <name>`；
//   · 端口已经在听 = 别的实例已经把它拉起来了 → **认领（adopt）**，不再起第二个。

import { execFile, spawn } from 'node:child_process';
import { mkdir, open, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { join } from 'node:path';

import { localISOString } from '@diy-agent/time';

/**
 * 日志面（**注入**，见 `setServiceLogger`）。
 *
 * 为什么不在这里 `import { openLog }`：那是 diy2 的装配层（`apps/diy2/server/log.ts`）——
 * 能力包反过来 import 应用，路径就绕回去了（##71 拆包时用户的原话：「不要啥都放到 app 里」）。
 * 结构上只要三个方法，比 `ChildLogger` 窄：这里不需要任何 OTel 概念。
 */
export interface ServiceLogger {
    info(message: string, data?: unknown): void;
    warn(message: string, data?: unknown): void;
    error(message: string, data?: unknown): void;
}

const silent: ServiceLogger = { info: () => {}, warn: () => {}, error: () => {} };

let log: ServiceLogger = silent;

/** 装配层启动时给一份；不给就只有静默（测试 / CLI 冷路径不灌日志） */
export function setServiceLogger(next: ServiceLogger): void {
    log = next;
}

/** 登记项（磁盘形状）。全部字段都可缺省，读的时候按 `parseServiceDecl` 补齐。 */
export interface ServiceDecl {
    /** 名字 = 目录名；只用 `[a-z0-9_-]` */
    readonly name: string;
    /** 一句话：它是干什么的（`diy2 service list` 里显示） */
    readonly desc: string;
    /** 可执行文件（绝对路径或 PATH 里的命令） */
    readonly command: string;
    readonly args: readonly string[];
    /** 工作目录 */
    readonly cwd: string;
    /** 监听端口；null = 这个服务不占端口（只能靠 pid 判活） */
    readonly port: number | null;
    /** 健康探测路径（HTTP，2xx/3xx 算健康）；空串 = 只做 TCP 连得通 */
    readonly path: string;
    /** dev / lab 起来时自动拉起 */
    readonly autoStart: boolean;
    /** 应用退出时一起停（缺省 false：守护服务不随应用死） */
    readonly stopWithApp: boolean;
    /** 额外环境变量（值里支持 `${DIY2_DEVICE_HOME}` 这类占位，见 expand） */
    readonly env: Readonly<Record<string, string>>;
    /** 起服务后等多久还没健康就判 failed（毫秒） */
    readonly startTimeoutMs: number;
    /**
     * 可选：这个服务**自带的 DSN**（Bugsink 的 Sentry DSN 就是它）。
     *
     * 为什么放在服务登记里而不是另一份配置：DSN 里的 key 就是**这个服务实例**发出来的，
     * 换个数据目录 / 重建项目就变了 —— 让它跟着登记走，才不会出现「服务换了、前端还在往旧地址报」。
     * 只在该服务 `running` 时才被取用（见 `runningServiceDsn`）。
     */
    readonly dsn: string;
    /**
     * 人**真正要打开**的地址（Bugsink 的 web 界面、Grafana 面板之类）。
     *
     * 与 `path` 分开：`path` 是给机器探活用的健康路径（2xx/3xx 算活着），
     * 而这个是人点进去看东西的入口 —— 经常不是同一个（探 `/healthz`、看 `/`）。
     * 空串时由 `port` 推一个 `http://127.0.0.1:<port>/`（见 `statusUrl`）。
     */
    readonly url: string;
    /**
     * **怎么用**：这个服务是干什么的 / 第一次用它要做什么 / 结果去哪里看。
     *
     * 为什么写进登记而不是只放文档：看这一页的人（包括 agent）需要当场就知道拿它干嘛，
     * 而文档要人先知道去哪找。允许换行（界面按段落显示）。
     */
    readonly usage: string;
}

/** 稳态（`status` 的取值）。`starting` / `blocked` 都是**能看见的中间态**，不是布尔。 */
export type ServiceState = 'stopped' | 'starting' | 'running' | 'failed' | 'blocked';

export interface ServiceStatus {
    readonly name: string;
    readonly state: ServiceState;
    readonly desc: string;
    readonly port: number | null;
    /** 数字 pid；认领来的（别的实例起的）也有值 —— 端口占用者探出来的 */
    readonly pid: number | null;
    /** true = 这个进程是本实例起的（能停）；false = 认领来的（停之前要人确认） */
    readonly owned: boolean;
    /** 最近一次状态迁移的时刻（ISO）；没有记录 = null */
    readonly since: string | null;
    /** 一句话：为什么是这个状态（failed / blocked 时必给） */
    readonly message: string | null;
    readonly logFile: string;
    /** 登记里的开关（界面要显示：它决定**下次启动**拉不拉） */
    readonly autoStart: boolean;
    readonly stopWithApp: boolean;
    /** 人能点开的地址（登记没写就按端口推；没端口 = 空串） */
    readonly url: string;
    /** 「怎么用」原文（登记没写 = 空串，界面给兜底提示而不是空白） */
    readonly usage: string;
    /**
     * 这个服务自带的 DSN（只有登记里写了才有值）。界面显示它，是因为「往哪报」是
     * 「怎么用」的一半 —— 但它**不需要人填**：`/api/info` 的 `monitor.dsn` 已经在
     * 服务 running 时把它注入前端了（见 `runningServiceDsn`）。
     */
    readonly dsn: string;
}

/** 上次退出的留档（只记「怎么退的」，不参与判活） */
interface ServiceRecord {
    readonly state: ServiceState;
    readonly message: string | null;
    readonly since: string;
}

const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const DEFAULT_START_TIMEOUT_MS = 20_000;
const STOP_TIMEOUT_MS = 5_000;
const STOP_POLL_MS = 100;

// ── 路径 ─────────────────────────────────────────────────────────────────────

/** 服务根：`<deviceHome>/services`。**设备级**（不是实例数据根）—— 一台机器一份。 */
export function servicesRoot(deviceHome: string): string {
    return join(deviceHome, 'services');
}

export function serviceDir(deviceHome: string, name: string): string {
    return join(servicesRoot(deviceHome), name);
}

export function declPath(deviceHome: string, name: string): string {
    return join(serviceDir(deviceHome, name), 'service.json');
}

/** 运行态目录：pid / state.json / 日志都在这（删得掉、不进 git） */
export function runDir(deviceHome: string, name: string): string {
    return join(serviceDir(deviceHome, name), 'run');
}

function pidPath(deviceHome: string, name: string): string {
    return join(runDir(deviceHome, name), 'pid');
}

function statePath(deviceHome: string, name: string): string {
    return join(runDir(deviceHome, name), 'state.json');
}

export function logPath(deviceHome: string, name: string): string {
    return join(runDir(deviceHome, name), 'service.log');
}

// ── 登记（读盘，宽容解析） ────────────────────────────────────────────────────

function str(value: unknown, fallback: string): string {
    return typeof value === 'string' ? value : fallback;
}

/**
 * 把磁盘上的 JSON 解析成登记项（**纯函数**，宽松）：登记是人手写的文件，字段错当没有，
 * 宁可用缺省值也不要拿半个对象去起进程。
 */
export function parseServiceDecl(name: string, raw: unknown, deviceHome: string): ServiceDecl | null {
    if (typeof raw !== 'object' || raw === null) return null;
    const o = raw as Record<string, unknown>;
    const command = typeof o['command'] === 'string' ? o['command'].trim() : '';
    // 没命令 = 这份登记没有意义（不是「用缺省命令」）：直接当不存在，免得 status 里挂一行幽灵
    if (command === '') return null;
    const rawArgs = Array.isArray(o['args']) ? o['args'] : [];
    const args = rawArgs.filter((x): x is string => typeof x === 'string');
    const rawEnv = typeof o['env'] === 'object' && o['env'] !== null ? (o['env'] as Record<string, unknown>) : {};
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(rawEnv)) {
        if (typeof value === 'string') env[key] = expand(value, deviceHome, name);
    }
    const port = typeof o['port'] === 'number' && Number.isInteger(o['port']) && o['port'] > 0 ? o['port'] : null;
    const timeout =
        typeof o['startTimeoutMs'] === 'number' && o['startTimeoutMs'] > 0
            ? o['startTimeoutMs']
            : DEFAULT_START_TIMEOUT_MS;
    const rawCwd = typeof o['cwd'] === 'string' && o['cwd'].trim() !== '' ? o['cwd'].trim() : null;
    return {
        name,
        desc: str(o['desc'], ''),
        command: expand(command, deviceHome, name),
        args: args.map((arg) => expand(arg, deviceHome, name)),
        // 缺省工作目录 = 服务自己的目录（数据、配置都在这下面，相对路径不至于落到进程 cwd）
        cwd: rawCwd === null ? serviceDir(deviceHome, name) : expand(rawCwd, deviceHome, name),
        port,
        path: str(o['path'], '/'),
        autoStart: o['autoStart'] !== false,
        stopWithApp: o['stopWithApp'] === true,
        env,
        startTimeoutMs: timeout,
        dsn: str(o['dsn'], '').trim(),
        url: str(o['url'], '').trim(),
        usage: str(o['usage'], '').trim(),
    };
}

/** `${name}` 占位：`${DIY2_DEVICE_HOME}` / `${DIY2_SERVICE_DIR}` / `${DIY2_SERVICE_NAME}` */
function expand(value: string, deviceHome: string, name: string): string {
    return value
        .replaceAll('${DIY2_DEVICE_HOME}', deviceHome)
        .replaceAll('${DIY2_SERVICE_DIR}', serviceDir(deviceHome, name))
        .replaceAll('${DIY2_SERVICE_NAME}', name);
}

/** 一份登记都没有时返回空数组（不报错：全新机器就是没有） */
export async function readServiceDecls(deviceHome: string, names?: readonly string[]): Promise<ServiceDecl[]> {
    const root = servicesRoot(deviceHome);
    let entries: string[];
    try {
        entries = await readdir(root);
    } catch {
        return [];
    }
    const wanted = names === undefined ? entries : entries.filter((entry) => names.includes(entry));
    const decls: ServiceDecl[] = [];
    for (const name of wanted.sort()) {
        if (!NAME_RE.test(name)) continue;
        const decl = await readServiceDecl(deviceHome, name);
        if (decl !== null) decls.push(decl);
    }
    return decls;
}

export async function readServiceDecl(deviceHome: string, name: string): Promise<ServiceDecl | null> {
    if (!NAME_RE.test(name)) return null;
    try {
        const raw: unknown = JSON.parse(await readFile(declPath(deviceHome, name), 'utf8'));
        return parseServiceDecl(name, raw, deviceHome);
    } catch {
        return null;
    }
}

/** 写一份登记（`diy2 service add` / 迁移脚本用；人也可以直接编辑那个 JSON） */
export async function writeServiceDecl(deviceHome: string, decl: ServiceDecl): Promise<string> {
    const path = declPath(deviceHome, decl.name);
    await mkdir(serviceDir(deviceHome, decl.name), { recursive: true });
    const body = {
        desc: decl.desc,
        command: decl.command,
        args: [...decl.args],
        cwd: decl.cwd,
        port: decl.port,
        path: decl.path,
        autoStart: decl.autoStart,
        stopWithApp: decl.stopWithApp,
        env: { ...decl.env },
        startTimeoutMs: decl.startTimeoutMs,
        ...(decl.dsn === '' ? {} : { dsn: decl.dsn }),
        ...(decl.url === '' ? {} : { url: decl.url }),
        ...(decl.usage === '' ? {} : { usage: decl.usage }),
    };
    await writeFile(path, `${JSON.stringify(body, null, 4)}\n`, 'utf8');
    return path;
}

// ── 探针 ─────────────────────────────────────────────────────────────────────

/** 端口在听（TCP 连得上）。200ms 就够：本机回环，连不上就是没听 */
export function portListening(port: number, host: string, timeoutMs: number): Promise<boolean> {
    return new Promise((resolve) => {
        const socket = connect({ port, host });
        const done = (alive: boolean): void => {
            socket.removeAllListeners();
            socket.destroy();
            resolve(alive);
        };
        socket.setTimeout(timeoutMs, () => done(false));
        socket.once('connect', () => done(true));
        socket.once('error', () => done(false));
    });
}

/** 健康：HTTP `GET <path>` 回 2xx/3xx。没有端口 / 探测失败都算不健康（不抛） */
export async function healthy(port: number, path: string, timeoutMs: number): Promise<boolean> {
    try {
        const res = await fetch(`http://127.0.0.1:${String(port)}${path}`, {
            redirect: 'manual',
            signal: AbortSignal.timeout(timeoutMs),
        });
        return res.status >= 200 && res.status < 400;
    } catch {
        return false;
    }
}

/** 端口占着的是谁：`lsof -F pcn` 的 `pid 123 (node)`；查不到 = null（服务名解析不到也不算错） */
export function portOwner(port: number): Promise<{ pid: number; command: string } | null> {
    // `lsof` 不在 PATH 里是常态（bot / 精简 shell 的 PATH 只有 /usr/bin:/bin:/usr/sbin…）：
    // 先试绝对路径再回落到 PATH。找不到就返回 null —— 提示是锦上添花，不能让「查不到占用者」
    // 把启停本身搞挂（与 db-holder 同一条口径）。
    return runLsof(port, 0);
}

const LSOF_CANDIDATES = ['/usr/sbin/lsof', '/usr/bin/lsof', 'lsof'];

function runLsof(port: number, from: number): Promise<{ pid: number; command: string } | null> {
    const bin = LSOF_CANDIDATES[from];
    if (bin === undefined) return Promise.resolve(null);
    return new Promise((resolve) => {
        // 这里用 execFile（异步）：启动路径上不许有同步阻塞的子进程调用
        execFile(
            bin,
            ['-nP', `-iTCP:${String(port)}`, '-sTCP:LISTEN', '-F', 'pcn'],
            { timeout: 3_000 },
            (error, stdout) => {
                const missing = error !== null && (error as NodeJS.ErrnoException).code === 'ENOENT';
                if (missing && stdout.trim() === '') {
                    resolve(runLsof(port, from + 1));
                    return;
                }
                if (error !== null && stdout.trim() === '') {
                    resolve(null);
                    return;
                }
                resolve(parseLsofOwner(stdout));
            },
        );
    });
}

/** 解析 `lsof -F pcn` 的输出（纯函数；只取第一条记录 —— 我们要的是「谁占着这个端口」） */
export function parseLsofOwner(output: string): { pid: number; command: string } | null {
    let pid: number | undefined;
    let command = 'unknown';
    for (const line of output.split('\n')) {
        if (line.startsWith('p')) pid = Number(line.slice(1));
        else if (line.startsWith('c')) command = line.slice(1);
        else if (line.startsWith('n') && pid !== undefined) return { pid, command };
    }
    return pid === undefined ? null : { pid, command };
}

// ── 运行态 ───────────────────────────────────────────────────────────────────

export function isPidAlive(pid: number): boolean {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        // EPERM = 有那个进程但发不了信号 ⇒ 活着
        return (error as NodeJS.ErrnoException).code === 'EPERM';
    }
}

async function readPid(deviceHome: string, name: string): Promise<number | null> {
    try {
        const parsed = Number.parseInt((await readFile(pidPath(deviceHome, name), 'utf8')).trim(), 10);
        return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
    } catch {
        return null;
    }
}

async function readRecord(deviceHome: string, name: string): Promise<ServiceRecord | null> {
    try {
        const raw = JSON.parse(await readFile(statePath(deviceHome, name), 'utf8')) as Record<string, unknown>;
        const state = raw['state'];
        if (
            state !== 'stopped' &&
            state !== 'starting' &&
            state !== 'running' &&
            state !== 'failed' &&
            state !== 'blocked'
        ) {
            return null;
        }
        return {
            state,
            message: typeof raw['message'] === 'string' ? raw['message'] : null,
            since: typeof raw['since'] === 'string' ? raw['since'] : localISOString(new Date(0)),
        };
    } catch {
        return null;
    }
}

async function writeRecord(
    deviceHome: string,
    name: string,
    state: ServiceState,
    message: string | null,
): Promise<void> {
    await mkdir(runDir(deviceHome, name), { recursive: true });
    const record: ServiceRecord = { state, message, since: localISOString(new Date()) };
    await writeFile(statePath(deviceHome, name), `${JSON.stringify(record)}\n`, 'utf8');
}

/** 现算一条状态（不写盘）：判活 = pid 活着 **且** 端口在听（有端口时） */
/**
 * 人能点开的地址：登记写了就用登记，没写就拿端口推一个。
 *
 * 只推 `http://127.0.0.1:<port>/`，**不拼 `path`** —— `path` 是探活路径（常见 `/healthz`），
 * 拿它当入口会把人送到一个 JSON 或 404 上。没端口（纯后台进程）= 空串，界面就不显示链接。
 */
function statusUrl(decl: ServiceDecl): string {
    if (decl.url !== '') return decl.url;
    return decl.port === null ? '' : `http://127.0.0.1:${String(decl.port)}/`;
}

export async function serviceStatus(deviceHome: string, name: string): Promise<ServiceStatus | null> {
    const decl = await readServiceDecl(deviceHome, name);
    if (decl === null) return null;
    const record = await readRecord(deviceHome, name);
    const pid = await readPid(deviceHome, name);
    const ownPidAlive = pid !== null && isPidAlive(pid);
    const listening = decl.port !== null && (await portListening(decl.port, '127.0.0.1', 300));
    const base = {
        name,
        desc: decl.desc,
        port: decl.port,
        owned: ownPidAlive && listening,
        logFile: logPath(deviceHome, name),
        autoStart: decl.autoStart,
        stopWithApp: decl.stopWithApp,
        url: statusUrl(decl),
        usage: decl.usage,
        dsn: decl.dsn,
    };
    if (decl.port === null) {
        // 没端口：只能靠 pid
        return ownPidAlive
            ? { ...base, state: 'running', pid, since: record?.since ?? null, message: null }
            : {
                  ...base,
                  state: record?.state === 'failed' ? 'failed' : 'stopped',
                  pid: null,
                  since: record?.since ?? null,
                  message: record?.message ?? null,
              };
    }
    if (listening) {
        if (ownPidAlive) return { ...base, state: 'running', pid, since: record?.since ?? null, message: null };
        const owner = await portOwner(decl.port);
        const who = owner === null ? '' : `（pid ${String(owner.pid)} ${owner.command}）`;
        // 端口在听但**不是**本应用起的：健康路径对得上才算「同一个服务，认领」；
        // 对不上就是「别人占着这个端口」—— 这两件事在界面上必须分得开（一个是 running，一个是 blocked）
        if (decl.path !== '' && (await healthy(decl.port, decl.path, 1_500))) {
            return {
                ...base,
                state: 'running',
                pid: owner?.pid ?? null,
                since: record?.since ?? null,
                message: `端口 ${String(decl.port)} 上的实例不是本应用起的${who}`,
            };
        }
        return {
            ...base,
            state: 'blocked',
            pid: owner?.pid ?? null,
            since: record?.since ?? null,
            message: `端口 ${String(decl.port)} 被别的进程占着${who}，健康探测（${decl.path}）不通`,
        };
    }
    if (ownPidAlive) return { ...base, state: 'starting', pid, since: record?.since ?? null, message: null };
    return {
        ...base,
        state: record?.state === 'failed' ? 'failed' : 'stopped',
        pid: null,
        since: record?.since ?? null,
        message: record?.message ?? null,
    };
}

export async function listServices(deviceHome: string): Promise<ServiceStatus[]> {
    const decls = await readServiceDecls(deviceHome);
    const out: ServiceStatus[] = [];
    for (const decl of decls) {
        const status = await serviceStatus(deviceHome, decl.name);
        if (status !== null) out.push(status);
    }
    return out;
}

/** 日志尾巴（`service.log` 的最后 N 行；文件不在 = 空串） */
export async function serviceLog(deviceHome: string, name: string, lines: number): Promise<string> {
    try {
        const text = await readFile(logPath(deviceHome, name), 'utf8');
        return text.split('\n').slice(-Math.max(1, lines)).join('\n').trimEnd();
    } catch {
        return '';
    }
}

// ── 启停 ─────────────────────────────────────────────────────────────────────

export interface StartOptions {
    /** 等健康的时长；缺省用登记里的 startTimeoutMs */
    readonly waitMs?: number;
    /** 已经在跑时也重起一次（`diy2 service restart`） */
    readonly restart?: boolean;
}

/**
 * 受管服务在跑时它自带的 DSN；没配 / 没跑 = null。
 *
 * 「没跑就不给」是**故意**的：给一个没人接的地址，前端会把错误报进虚空，
 * 而开发者的结论却是「监控是通的」。宁可这一屏不报，也不假装上报成功。
 */
export async function runningServiceDsn(deviceHome: string, name: string): Promise<string | null> {
    const decl = await readServiceDecl(deviceHome, name);
    if (decl === null || decl.dsn === '') return null;
    const status = await serviceStatus(deviceHome, name);
    return status?.state === 'running' ? decl.dsn : null;
}

/**
 * 改登记里的开关（界面用）。**只改登记，不动正在跑的进程**：
 * `autoStart` 的语义是「下次实例启动时拉不拉」，当场启动/停止是另外两个动作
 * （`startService` / `stopService`）—— 把两者混成一个开关，人就会分不清
 * 「我关的是开关还是进程」。
 */
export async function updateServiceConfig(
    deviceHome: string,
    name: string,
    patch: { readonly autoStart?: boolean; readonly stopWithApp?: boolean },
): Promise<ServiceStatus> {
    if (!NAME_RE.test(name)) throw new Error(`服务名不合法：${name}`);
    const path = declPath(deviceHome, name);
    /*
     * **在原始 JSON 上打补丁**，而不是 `parse → 改 → 写回`（2026-12-12 的 bug）：
     * 解析会把 `${DIY2_DEVICE_HOME}` 这类占位**展开成绝对路径**，写回就把人的模板烧硬了；
     * 而且 `writeServiceDecl` 只序列化它认识的字段 —— 上一版正好漏了 `url` / `usage`，
     * 于是「在界面上点一下 autoStart 开关」，这个服务的地址与「怎么用」就整段消失
     * （真机上验到，不是推演）。
     *
     * 所以这里只碰两个键，其余字段（包括我们不认识的）原样留着。
     */
    let raw: Record<string, unknown>;
    try {
        const parsed: unknown = JSON.parse(await readFile(path, 'utf8'));
        if (typeof parsed !== 'object' || parsed === null) throw new Error('登记不是一个对象');
        raw = { ...(parsed as Record<string, unknown>) };
    } catch (cause) {
        throw new Error(`读不了登记：${path}（${cause instanceof Error ? cause.message : String(cause)}）`);
    }
    if (patch.autoStart !== undefined) raw['autoStart'] = patch.autoStart;
    if (patch.stopWithApp !== undefined) raw['stopWithApp'] = patch.stopWithApp;
    await mkdir(serviceDir(deviceHome, name), { recursive: true });
    await writeFile(path, `${JSON.stringify(raw, null, 4)}\n`, 'utf8');
    log.info('改服务登记', { service: name, autoStart: patch.autoStart, stopWithApp: patch.stopWithApp });
    return (await serviceStatus(deviceHome, name))!;
}

/**
 * 重起 = 停 + 起，但**不许顺手杀别人**。
 *
 * 上一版是 `stopService(..., {force: true})` —— 界面上点「重起」，如果那个端口被一个
 * 无关进程占着，就把人家 SIGKILL 了（force 的语义是「人明确知道自己在停别人的东西」，
 * 不该由一个「重起」按钮替人做主）。现在碰到「不是本实例起的 / 端口被别人占着」就报错，
 * 把判断权交回去（人想强停可以 `diy2 service stop <name> --force`）。
 */
export async function restartService(
    deviceHome: string,
    name: string,
    opts?: { readonly force?: boolean },
): Promise<ServiceStatus> {
    const current = await serviceStatus(deviceHome, name);
    if (current === null) throw new Error(`没有这个服务：${name}（登记文件 ${declPath(deviceHome, name)}）`);
    const foreign = (current.state === 'running' && !current.owned) || current.state === 'blocked';
    if (foreign && opts?.force !== true) {
        // 说法与命令行的 `--force` 对齐：界面与 CLI 走的是同一个 `restartService`，
        // 一个说「加 --force」、一个说「点强制重起」，人两边都看得懂。
        throw new Error(
            `端口 ${String(current.port ?? '?')} 上是别人的进程（pid ${String(current.pid ?? '?')}）—— ` +
                `要强杀就再点一次「强制重起」，或 \`diy2 service restart ${name} --force\``,
        );
    }
    await stopService(deviceHome, name, opts?.force === true ? { force: true } : undefined);
    return startService(deviceHome, name);
}

/**
 * 起一个服务。**幂等**：已经在听就认领；端口被别人占着就报 blocked（不抢、不重复起）。
 *
 * 进程是 detached 的（独立进程组 + 自己的日志 fd）：应用退了它继续跑，停它要显式
 * `stopService`。这不是疏忽 —— 崩溃监控在 dev 停了以后仍然得收东西。
 */
export async function startService(deviceHome: string, name: string, opts?: StartOptions): Promise<ServiceStatus> {
    const decl = await readServiceDecl(deviceHome, name);
    if (decl === null) throw new Error(`没有这个服务：${name}（登记文件 ${declPath(deviceHome, name)}）`);

    if (opts?.restart === true) await stopService(deviceHome, name, { force: true });

    // 端口已经在听：认领（同一台机器上第二个实例也会走到这儿 —— 不能起第二个）
    if (decl.port !== null && (await portListening(decl.port, '127.0.0.1', 300))) {
        if (await healthy(decl.port, decl.path, 1_500)) {
            log.info('服务已在运行，认领不再起第二个', { service: name, port: decl.port });
            await writeRecord(deviceHome, name, 'running', null);
            return (await serviceStatus(deviceHome, name))!;
        }
        const owner = await portOwner(decl.port);
        const who = owner === null ? '' : `（pid ${String(owner.pid)} ${owner.command}）`;
        const message = `端口 ${String(decl.port)} 已被别的进程占着${who}，不抢占`;
        await writeRecord(deviceHome, name, 'blocked', message);
        log.warn('服务起不来：端口被占', { service: name, port: decl.port, owner: owner ?? undefined });
        return (await serviceStatus(deviceHome, name))!;
    }

    // 走到这里说明端口不听 ⇒ 接下来一定要 spawn 一个新的。但记账里可能还挂着一个**活着的**
    // 旧实例（进程在、端口没起来 —— 卡的 venv、卡住的 python 都长这样）。直接 spawn 会把
    // pid 文件覆盖成新的，旧进程从此没有任何账可查，直到重启机器才消失。
    // 真机踩到（2026-12-12）：自愈重起每漏一个约 29MB，8 天攒了 28 个、swap 打满导致整机卡死。
    // 所以：起新的之前先把旧的收走（stopService 认的就是这份 pid 记账）。
    const stalePid = await readPid(deviceHome, name);
    if (stalePid !== null && isPidAlive(stalePid)) {
        log.warn('端口没起来但记账里还有个活着的旧实例，先收走再起', { service: name, pid: stalePid });
        await stopService(deviceHome, name, { force: true });
    }

    await mkdir(runDir(deviceHome, name), { recursive: true });
    await mkdir(decl.cwd, { recursive: true });
    // 日志用 fd 直接交给子进程（它的 stdout/stderr 就落在服务日志里，不经本进程转发）：
    // 用 promises 的 open 拿 fd，spawn 之后本进程这一份立刻关掉（子进程已 dup，不受影响）
    const logHandle = await open(logPath(deviceHome, name), 'a');
    const fd = logHandle.fd;
    let child;
    // 命令写错（路径不存在 / 没权限）时 spawn 不会抛，而是**异步**发 'error' 事件 ——
    // 必须在 spawn 之后**同一拍**就把监听挂上：中间只要 await 一下（这里是关闭日志 fd），
    // 事件就赶在没有监听者的时候发出，变成未捕获异常（u64 实测：登记写错 venv 路径，
    // 整个 CLI 进程当场崩掉；vitest 里表现为 Unhandled Errors）。
    const spawnError: { readonly last: Error | null } = { last: null };
    try {
        child = spawn(decl.command, [...decl.args], {
            cwd: decl.cwd,
            env: { ...process.env, ...decl.env, DIY2_SERVICE: name },
            // detached：独立进程组（停的时候能整组收掉），且不跟父进程一起被带走
            detached: true,
            stdio: ['ignore', fd, fd],
        });
        child.once('error', (error) => {
            (spawnError as { last: Error | null }).last = error;
        });
    } finally {
        await logHandle.close();
    }
    const pid = child.pid ?? null;
    if (pid === null) {
        // 命令不存在时 spawn **同步**就失败：pid 拿不到，'error' 事件在下一拍才来。
        // 等它一拍（≤500ms），把人该看的那句话（哪个命令起不来）写进留档 —— 不抛：
        // 「这个服务起不来」是状态，不是调用方的异常（u64：CLI 曾因此整进程崩掉）。
        const deadline = Date.now() + 500;
        while (spawnError.last === null && Date.now() < deadline) await delay(50);
        const why = spawnError.last === null ? 'spawn 没有返回 pid' : spawnError.last.message;
        const message = `命令起不来：${why}（登记的 command = ${decl.command}）`;
        await writeRecord(deviceHome, name, 'failed', message);
        log.error('服务命令起不来', { service: name, command: decl.command });
        return (await serviceStatus(deviceHome, name))!;
    }
    child.unref();
    // 退出事件是**唯一**可靠的「它死了」判据：`isPidAlive` 在进程刚退、尸体还没被回收的那一刻
    // 仍会回 true（真机踩到：秒退的服务被报成 running，日志里什么都没有）
    // 用对象装箱而不是裸变量：TS 的控制流分析看不到回调里的赋值，会把它窄成 never
    const exitState: { readonly last: { code: number | null; signal: NodeJS.Signals | null } | null } = {
        last: null,
    };
    child.once('exit', (code, signal) => {
        (exitState as { last: { code: number | null; signal: NodeJS.Signals | null } | null }).last = { code, signal };
    });
    await writeFile(pidPath(deviceHome, name), `${String(pid)}\n`, 'utf8');
    await writeRecord(deviceHome, name, 'starting', null);
    log.info('服务已拉起', { service: name, pid, port: decl.port, command: decl.command });

    const waitMs = opts?.waitMs ?? decl.startTimeoutMs;
    const deadline = Date.now() + waitMs;
    // 没端口的服务只能证明「它没马上退」：给它 800ms（或登记的等待时长，取小）
    const graceMs = Math.min(waitMs, 800);
    const spawnedAt = Date.now();
    while (Date.now() < deadline) {
        if (spawnError.last !== null || exitState.last !== null || !isPidAlive(pid)) break;
        if (decl.port === null) {
            if (Date.now() - spawnedAt >= graceMs) {
                await writeRecord(deviceHome, name, 'running', null);
                return (await serviceStatus(deviceHome, name))!;
            }
            await delay(100);
            continue;
        }
        if (await healthy(decl.port, decl.path, 1_500)) {
            await writeRecord(deviceHome, name, 'running', null);
            return (await serviceStatus(deviceHome, name))!;
        }
        await delay(200);
    }
    // 到点还没健康：进程还活着就留着（慢启动），死了就说死因 + 日志尾
    if (exitState.last === null && isPidAlive(pid)) {
        await writeRecord(deviceHome, name, 'starting', `等了 ${String(waitMs)}ms 还没健康（进程还在，可能只是慢）`);
        log.warn('服务启动超时但进程还活着', { service: name, pid });
        return (await serviceStatus(deviceHome, name))!;
    }
    if (spawnError.last !== null) {
        const message = `命令起不来：${spawnError.last.message}（登记的 command = ${decl.command}）`;
        await writeRecord(deviceHome, name, 'failed', message);
        log.error('服务命令起不来', { service: name, command: decl.command, err: spawnError.last.message });
        return (await serviceStatus(deviceHome, name))!;
    }
    const tail = await serviceLog(deviceHome, name, 10);
    const how = exitState.last === null ? '' : `（exit ${String(exitState.last.code ?? exitState.last.signal)}）`;
    const message = `进程退出（pid ${String(pid)}）${how}${tail === '' ? '' : `：${tail.split('\n').slice(-1)[0] ?? ''}`}`;
    await writeRecord(deviceHome, name, 'failed', message);
    log.error('服务启动失败', { service: name, pid, tail });
    return (await serviceStatus(deviceHome, name))!;
}

/** 停服务时 pid 记账已经丢了 —— 留档说清「找不到那个进程」，别让人以为停干净了 */
const NO_PID_NOTE = '没有 pid 记账，无法确认早前起的实例是否还在（端口上没有别的进程）';

export interface StopOptions {
    /** 停别人起的那个（认领来的）；缺省拒绝 —— 不是我们起的，凭什么替人杀 */
    readonly force?: boolean;
}

/** 停一个服务：SIGTERM 整组 → 等 → SIGKILL；清掉 pid 文件，状态记 stopped */
export async function stopService(deviceHome: string, name: string, opts?: StopOptions): Promise<ServiceStatus> {
    const decl = await readServiceDecl(deviceHome, name);
    if (decl === null) throw new Error(`没有这个服务：${name}`);
    let pid = await readPid(deviceHome, name);
    if (pid === null && decl.port !== null) {
        const owner = await portOwner(decl.port);
        if (owner !== null && opts?.force === true) pid = owner.pid;
        if (owner !== null && opts?.force !== true) {
            await writeRecord(
                deviceHome,
                name,
                'blocked',
                `端口 ${String(decl.port)} 上是 pid ${String(owner.pid)}（${owner.command}），不是本应用起的；要停加 --force`,
            );
            return (await serviceStatus(deviceHome, name))!;
        }
    }
    if (pid !== null && isPidAlive(pid)) {
        killTree(pid, 'SIGTERM');
        const deadline = Date.now() + STOP_TIMEOUT_MS;
        while (isPidAlive(pid) && Date.now() < deadline) await delay(STOP_POLL_MS);
        if (isPidAlive(pid)) killTree(pid, 'SIGKILL');
        // 进程没了 ≠ 端口放开了：内核回收 socket 要一拍。不等这一拍，
        // 紧接着的 serviceStatus 会看到「端口还在听」→ 报 blocked（真机踩到：force 停完还说占着）
        const portDeadline = Date.now() + 2_000;
        while (decl.port !== null && Date.now() < portDeadline) {
            if (!(await portListening(decl.port, '127.0.0.1', 300))) break;
            await delay(STOP_POLL_MS);
        }
        log.info('服务已停', { service: name, pid });
    }
    if (pid === null) {
        // 记账里连 pid 都没有（文件丢了、或被别的实例覆盖过）：端口上又没人 ⇒ 那个进程真的找不到了。
        // 真机踩到（2026-12-12）：自愈重起覆盖 pid 记账后，这里会静默报 stopped，孤儿从此没人知道。
        // 找不到就直说找不到，别装作停干净了。
        log.warn('没有 pid 记账，无法确认早前起的实例是否还在', { service: name, port: decl.port });
    }
    await rm(pidPath(deviceHome, name), { force: true });
    await writeRecord(deviceHome, name, 'stopped', pid === null ? NO_PID_NOTE : null);
    return (await serviceStatus(deviceHome, name))!;
}

/** 先发给进程组（detached 起的，组号 = pid），组发不到再单发 —— Windows 上没有组信号，退回单杀 */
function killTree(pid: number, signal: NodeJS.Signals): void {
    try {
        process.kill(-pid, signal);
        return;
    } catch {
        /* 不是组长（或被别的实例起的）—— 退回单进程 */
    }
    try {
        process.kill(pid, signal);
    } catch {
        /* 已经没了 */
    }
}

/**
 * 应用启动时把 autoStart 的服务拉起来。
 *
 * 顺序**串行**：同时起几个服务会把启动期的日志搅在一起，出问题时看不出是哪一条慢。
 * 单个失败只记日志、不拦启动 —— 监控服务起不来不该让整个 app 起不来。
 */
export async function autoStartServices(deviceHome: string): Promise<ServiceStatus[]> {
    const decls = (await readServiceDecls(deviceHome)).filter((decl) => decl.autoStart);
    const started: ServiceStatus[] = [];
    for (const decl of decls) {
        try {
            started.push(await startService(deviceHome, decl.name));
        } catch (error) {
            log.error('自动拉起失败', { service: decl.name, err: (error as Error).message });
        }
    }
    return started;
}

/** 状态一行（boot 日志与 CLI 用同一份措辞：同一个事实两处措辞就会有两种说法） */
export function formatServiceStatus(status: ServiceStatus): string {
    const port = status.port === null ? '' : ` :${String(status.port)}`;
    const message = status.message === null ? '' : `（${status.message}）`;
    return `${status.name} → ${status.state}${port}${message}`;
}

/**
 * 启动闸门（生产入口 `server/index.ts` 与 dev 入口 `server/dev.ts` 都走这一条）。
 *
 * 不起的两种情形：`env === 'test'`（单测会碰真机的端口与服务）、`DIY2_SERVICES=off`（临时关）。
 * 不 await、失败只记日志：外部服务起不来不该把实例的可用时间往后推。
 */
export function autoStartOnBoot(
    config: { readonly deviceHome: string; readonly env: string },
    notify: (status: ServiceStatus) => void,
): void {
    if (config.env === 'test') return;
    if (process.env['DIY2_SERVICES'] === 'off') return;
    void autoStartServices(config.deviceHome).then((started) => {
        for (const status of started) notify(status);
    });
}

/**
 * 巡检的启动闸门（与 `autoStartOnBoot` 同一套条件：test / `DIY2_SERVICES=off` 不起）。
 *
 * 返回 null = 这次没开巡检（调用方不用记心，直接 `handle?.stop()`）。
 */
export function superviseOnBoot(
    config: { readonly deviceHome: string; readonly env: string },
    onEvent?: (line: string) => void,
): ServiceSupervisor | null {
    if (config.env === 'test') return null;
    if (process.env['DIY2_SERVICES'] === 'off') return null;
    return superviseServices({ deviceHome: config.deviceHome, ...(onEvent === undefined ? {} : { onEvent }) });
}

/** 应用退出时停掉 `stopWithApp` 的服务（缺省没有 —— 守护服务不随应用死） */
export async function stopWithAppServices(deviceHome: string): Promise<void> {
    for (const decl of await readServiceDecls(deviceHome)) {
        if (!decl.stopWithApp) continue;
        try {
            await stopService(deviceHome, decl.name, { force: true });
        } catch {
            /* 关闭路径上不抛：退出优先 */
        }
    }
}

// ── 自愈（u65） ──────────────────────────────────────────────────────────────

/**
 * 巡检口径：**只看 autoStart 的服务**，而且只在「不是人停的」时候才动手。
 *
 * 「人停的」判据是留档：`stopService` 会把 `run/state.json` 记成 `stopped`，
 * 于是 `diy2 service stop bugsink` 之后巡检**永远不会**把它复活 —— 这是这套机制最容易写错的一处
 * （少了它，人会遇到「我停了它，5 秒后它自己又起来了」）。
 */
export interface SupervisorOptions {
    readonly deviceHome: string;
    /** 巡检间隔（缺省 5s） */
    readonly intervalMs?: number;
    /** 连续崩溃最多自愈几次（缺省 3）。用完就停手，留一条说清原因的 failed */
    readonly maxRestarts?: number;
    /** 每次重起前等多久（缺省 2s / 10s / 30s；下标用完取最后一个） */
    readonly backoffMs?: readonly number[];
    /** 事件回调（boot 日志用）；缺省只写模块日志 */
    readonly onEvent?: (line: string) => void;
}

export interface ServiceSupervisor {
    /** 手动巡检一次（单测与排障用；定时器走的是同一条） */
    tick(): Promise<ServiceStatus[]>;
    stop(): void;
}

interface Supervision {
    /** 连续崩了几次（一 running 就清零） */
    restarts: number;
    /** 下一次允许重起的时刻（退避） */
    nextRestartAt: number;
    /** 上次报过的消息：同一件事不每 5 秒刷一遍 */
    reported: string | null;
}

const DEFAULT_BACKOFF_MS = [2_000, 10_000, 30_000] as const;

/**
 * 「已停止自愈」那句结论的**唯一**写法（supervisor 写进 failed 记录的就是它）。
 *
 * 为什么单独抽出来 + 反过来还要「拆套」：这句话写进 `state.json` 之后，下一轮
 * `serviceStatus().message` 读回来的就是**它自己**。若再当成「最后一次的原因」包一层，
 * 每 5 秒就长一截 —— 实测一天能把一条消息涨到 4.6KB × 2200 行/份日志（#101）。
 */
function stoppedVerdict(name: string, restarts: number, reason: string): string {
    return `受管服务 ${name} 连续崩溃 ${String(restarts)} 次，已停止自愈（最后一次：${reason}）`;
}

const VERDICT_TAIL = '已停止自愈（最后一次：';

/** 这句话是不是 supervisor 自己合成的结论（而不是启动器 / 进程给的真实失败原因） */
function isStoppedVerdict(name: string, message: string | null): boolean {
    return message !== null && message.startsWith(`受管服务 ${name} 连续崩溃 `) && message.includes(VERDICT_TAIL);
}

/**
 * 取「真实原因」：遇到自己写的结论就拆掉外面那层（历史遗留的多层套娃循环拆干净）。
 * 拆出来是空的当没有。
 */
function realReasonOf(name: string, message: string | null): string | null {
    let text = message ?? '';
    while (isStoppedVerdict(name, text)) {
        const at = text.indexOf(VERDICT_TAIL);
        text = text.slice(at + VERDICT_TAIL.length);
        if (text.endsWith('）')) text = text.slice(0, -1);
    }
    return text === '' ? null : text;
}

export function superviseServices(opts: SupervisorOptions): ServiceSupervisor {
    const intervalMs = opts.intervalMs ?? 5_000;
    const maxRestarts = opts.maxRestarts ?? 3;
    const backoff = opts.backoffMs !== undefined && opts.backoffMs.length > 0 ? opts.backoffMs : DEFAULT_BACKOFF_MS;
    const state = new Map<string, Supervision>();
    let stopped = false;
    let ticking = false;

    const say = (line: string, detail?: Record<string, unknown>): void => {
        log.warn(line, detail);
        opts.onEvent?.(line);
    };

    const supervisionOf = (name: string): Supervision => {
        const known = state.get(name);
        if (known !== undefined) return known;
        const fresh: Supervision = { restarts: 0, nextRestartAt: 0, reported: null };
        state.set(name, fresh);
        return fresh;
    };

    const tick = async (): Promise<ServiceStatus[]> => {
        if (stopped || ticking) return [];
        ticking = true;
        const out: ServiceStatus[] = [];
        try {
            for (const decl of (await readServiceDecls(opts.deviceHome)).filter((d) => d.autoStart)) {
                const status = await serviceStatus(opts.deviceHome, decl.name);
                if (status === null) continue;
                out.push(status);
                const sup = supervisionOf(decl.name);

                if (status.state === 'running') {
                    // 活着：退避与计数都归零（下一次崩溃重新数）
                    sup.restarts = 0;
                    sup.nextRestartAt = 0;
                    sup.reported = null;
                    continue;
                }

                // 端口被别人占着：不是我们的进程死了，**不重起**（起了也起不来，只会刷屏）
                if (status.state === 'blocked') {
                    const line = `受管服务 ${decl.name} 起不来：${status.message ?? '端口被占'}`;
                    if (sup.reported !== line) {
                        sup.reported = line;
                        say(line, { service: decl.name, port: decl.port });
                    }
                    continue;
                }

                // 人停的：留档是 stopped → 永远不复活
                const record = await readRecord(opts.deviceHome, decl.name);
                if (record?.state === 'stopped') continue;

                // 起了一半（进程在、端口没起）：给它 2×startTimeout 的宽限，超了就当崩了
                if (status.state === 'starting') {
                    const since = status.since === null ? NaN : Date.parse(status.since);
                    const grace = decl.startTimeoutMs * 2;
                    if (Number.isNaN(since) || Date.now() - since <= grace) continue;
                }

                if (Date.now() < sup.nextRestartAt) continue;

                if (sup.restarts >= maxRestarts) {
                    const reason = realReasonOf(decl.name, status.message) ?? '未知';
                    const line = stoppedVerdict(decl.name, sup.restarts, reason);
                    if (sup.reported !== line) {
                        sup.reported = line;
                        // 留档说清「不是没发现，是主动停手」—— 否则第二天看只剩一个 failed，看不出区别
                        await writeRecord(opts.deviceHome, decl.name, 'failed', line);
                        say(line, { service: decl.name, restarts: sup.restarts });
                    }
                    continue;
                }

                // 旧实例的 pid 现在就得记下来：重起会把它从 pid 记账里覆盖掉，
                // 事后想追「当时被收走的是哪个进程」就只剩这一处（真机排查时最缺的就是它）。
                const stalePid = await readPid(opts.deviceHome, decl.name);
                sup.restarts += 1;
                sup.nextRestartAt = Date.now() + (backoff[Math.min(sup.restarts - 1, backoff.length - 1)] ?? 0);
                say(`受管服务 ${decl.name} 不在了（第 ${String(sup.restarts)} 次自愈重起）`, {
                    service: decl.name,
                    lastMessage: status.message,
                    ...(stalePid === null ? {} : { stalePid }),
                });
                try {
                    const restarted = await startService(opts.deviceHome, decl.name, {
                        // 重起＝先把旧的收走。不传 restart 就会直接 spawn 第二个、把 pid 记账覆盖成新的，
                        // 旧进程从此刻失联（detached + unref 让它活到重启机器）。真机踩到：8 天攒 28 个。
                        restart: true,
                        // 重起时的等待收窄：巡检不能被一个慢启动的服务占住一整轮
                        waitMs: Math.min(decl.startTimeoutMs, 10_000),
                    });
                    out[out.length - 1] = restarted;
                    if (stalePid !== null) log.info('自愈重起已收走旧实例', { service: decl.name, pid: stalePid });
                } catch (error) {
                    say(`受管服务 ${decl.name} 重起失败：${(error as Error).message}`, { service: decl.name });
                }
            }
        } finally {
            ticking = false;
        }
        return out;
    };

    const timer = setInterval(() => {
        void tick();
    }, intervalMs);
    timer.unref();

    return {
        tick,
        stop: () => {
            stopped = true;
            clearInterval(timer);
        },
    };
}

function delay(ms: number): Promise<void> {
    return new Promise((resolve) => {
        setTimeout(resolve, ms);
    });
}
