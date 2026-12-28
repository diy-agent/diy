// server/probe.ts —— 实例探活 + **身份校验**（服务端 / CLI / dev 启动器共用一份）。
//
// 为什么探活必须验身份：`app.port` 只记得「上次监听的端口」，不记得「那次是谁在监听」。
// 端口释放后可能被**另一个实例**（别的 worktree / 别的数据根）占用，只探「这个端口有 HTTP
// 响应」就会把别人的实例当自己用（仓库 ##328 的现场：生产与 dev 互相串台）。
// 唯一可靠的判据是**活体自报**：连上去问 `/api/info`，比它回报的 home。
//
// 这里也是 `probeMine`（「本数据根的实例」）的唯一实现：CLI 的 `port` / `stop` / `web`
// 与删掉的 bin 旧实现共用它 —— 判据只有一份，就不会出现「bin 认为是自己、CLI 认为不是」。
//
// 2026-12-28（批 16 / u57）：`app.port` / 注册表等残存记录**只当候选端口线索**，不再当存活判据；
// 记录缺失或过时时用 `scanDiyInstances` 做有界端口扫描（`/api/info` 自报 home 才算数），
// 旧实例发现 / 杀进程 / 复用都走同一份实时信息。

import { realpath } from 'node:fs/promises';
import { join } from 'node:path';

import { APP_ID, PROD_DEFAULT_PORT, readPortFile, samePath, type DiyConfig } from './config';
import type { DiyAppInfo } from './info';

export interface ProbeResult {
    /** mine = 本数据根的实例；other = 别人的实例；none = 端口上没人应答 */
    kind: 'mine' | 'other' | 'none';
    port: number;
    info?: DiyAppInfo;
}

/** 取某端口的 `/api/info`（连接 + 读回的总预算 timeoutMs）；不可信回包抛错 */
export async function fetchInfo(port: number, timeoutMs: number): Promise<DiyAppInfo> {
    const response = await fetch(`http://127.0.0.1:${port}/api/info`, {
        signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const body = (await response.json()) as Partial<DiyAppInfo>;
    if (body.app !== APP_ID || typeof body.home !== 'string' || typeof body.pid !== 'number') {
        throw new Error('不是 diy 实例');
    }
    return body as DiyAppInfo;
}

/** 探测某端口上的实例身份（home 是本进程认定的数据根） */
export async function probe(
    port: number,
    home: string,
    timeoutMs: number,
    fetchInfoImpl: (port: number, timeoutMs: number) => Promise<DiyAppInfo> = fetchInfo,
): Promise<ProbeResult> {
    try {
        const info = await fetchInfoImpl(port, timeoutMs);
        return { kind: samePath(info.home, home) ? 'mine' : 'other', port, info };
    } catch {
        return { kind: 'none', port };
    }
}

// ── 实时发现：有界端口扫描 + `/api/info` 身份校验 ─────────────────────────

/** 缺省扫描区间：生产缺省 5192 与常见 lab / 手工端口都在里面 */
export const DEFAULT_SCAN_RANGE = { from: 5000, to: 6000 } as const;
const DEFAULT_SCAN_TIMEOUT_MS = 350;
const DEFAULT_SCAN_BUDGET_MS = 1_500;
const DEFAULT_SCAN_CONCURRENCY = 64;

export interface ScanDiyInstancesOptions {
    /** 明确要探的端口（与 range 合并、去重） */
    ports?: readonly number[];
    /** 有界扫描区间（含两端）；null / 缺省 = 不扫区间，只探 ports */
    range?: { from: number; to: number } | null;
    /** 并发数（缺省 64） */
    concurrency?: number;
    /** 单个 `/api/info` 超时（缺省 350ms） */
    timeoutMs?: number;
    /** 总预算（缺省 1500ms；到点返回已收到的结果） */
    budgetMs?: number;
    /** 测试注入：替代真实 fetchInfo（抛错 = 这个端口不是 diy） */
    fetchInfo?: (port: number, timeoutMs: number) => Promise<DiyAppInfo>;
}

function validPort(port: number): boolean {
    return Number.isInteger(port) && port > 0 && port < 65536;
}

/** 候选端口列表（去重、排序） */
export function scanPortsOf(opts: Pick<ScanDiyInstancesOptions, 'ports' | 'range'>): number[] {
    const set = new Set<number>();
    for (const port of opts.ports ?? []) {
        if (validPort(port)) set.add(port);
    }
    if (opts.range !== null && opts.range !== undefined) {
        const from = Math.max(1, Math.min(opts.range.from, opts.range.to));
        const to = Math.min(65535, Math.max(opts.range.from, opts.range.to));
        for (let port = from; port <= to; port += 1) set.add(port);
    }
    return [...set].sort((a, b) => a - b);
}

/**
 * 实时扫描本机 diy 实例：对候选端口并发问 `GET /api/info`，只认 `app === 'diy'` 的自报。
 *
 * 不是「有端口就认」——每个端口都要过 `/api/info` 身份校验；总预算封顶（启动 / 迁移路径上不许被
 * 成千上万个拒绝连接拖死）。
 */
export async function scanDiyInstances(opts: ScanDiyInstancesOptions = {}): Promise<DiyAppInfo[]> {
    const ports = scanPortsOf(opts);
    if (ports.length === 0) return [];
    const fetchImpl = opts.fetchInfo ?? fetchInfo;
    const timeoutMs = opts.timeoutMs ?? DEFAULT_SCAN_TIMEOUT_MS;
    const deadline = Date.now() + (opts.budgetMs ?? DEFAULT_SCAN_BUDGET_MS);
    const concurrency = Math.max(1, Math.min(opts.concurrency ?? DEFAULT_SCAN_CONCURRENCY, ports.length));
    const found: DiyAppInfo[] = [];
    let next = 0;

    const worker = async (): Promise<void> => {
        for (;;) {
            if (Date.now() > deadline) return;
            const index = next;
            next += 1;
            if (index >= ports.length) return;
            const port = ports[index]!;
            try {
                const info = await fetchImpl(port, timeoutMs);
                if (info.app === APP_ID) found.push(info);
            } catch {
                /* 端口没人 / 不是 diy / 超时：正常，继续 */
            }
        }
    };
    await Promise.all(Array.from({ length: concurrency }, () => worker()));

    // 同一实例可能被多个候选命中（port 回包相同）：按 pid+port 去重
    const seen = new Set<string>();
    const out: DiyAppInfo[] = [];
    for (const info of found) {
        const key = `${String(info.pid)}:${String(info.port ?? '')}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(info);
    }
    return out.sort((a, b) => (a.port ?? 0) - (b.port ?? 0));
}

/** 两个路径是不是同一个数据根（优先 realpath：Windows junction / 软链也要认） */
export async function sameHomePath(a: string, b: string): Promise<boolean> {
    if (samePath(a, b)) return true;
    try {
        return samePath(await realpath(a), await realpath(b));
    } catch {
        return false;
    }
}

export interface HomeInstanceScanOptions extends ScanDiyInstancesOptions {
    /** 额外候选端口（注册表 / 调用方给的线索；全部经 `/api/info` 验证） */
    hintPorts?: readonly number[];
    /** 是否做有界端口扫描（缺省 true：记录缺失 / 过时也能发现活实例） */
    scan?: boolean;
    /** 是否读各 home 的 `app.port` 当候选线索（缺省 true；只做线索，不证明存活） */
    portFiles?: boolean;
}

/**
 * 找这些数据根上的**活** diy 实例（实时）：候选端口来自
 *   ① 显式 `ports` / `hintPorts`（线索）
 *   ② 各 home 的 `app.port`（线索）
 *   ③ 有界扫描区间（缺省 5000–6000）
 * 三者一律经 `/api/info` 的 `home` 自报过滤 —— 没有记录也找得到，有记录也不盲信。
 */
export async function findHomeInstances(
    homes: readonly string[],
    opts: HomeInstanceScanOptions = {},
): Promise<DiyAppInfo[]> {
    if (homes.length === 0) return [];
    const ports = new Set<number>();
    for (const port of opts.ports ?? []) ports.add(port);
    for (const port of opts.hintPorts ?? []) ports.add(port);
    if (opts.portFiles !== false) {
        for (const home of homes) {
            const recorded = await readPortFile(join(home, 'app.port'));
            if (recorded !== null) ports.add(recorded);
        }
    }
    if (opts.scan !== false) ports.add(PROD_DEFAULT_PORT);
    const range = opts.range !== undefined ? opts.range : opts.scan === false ? null : DEFAULT_SCAN_RANGE;
    const all = await scanDiyInstances({
        ...opts,
        ports: [...ports],
        ...(range === null ? { range: null } : { range }),
    });
    const out: DiyAppInfo[] = [];
    for (const info of all) {
        for (const home of homes) {
            if (await sameHomePath(info.home, home)) {
                out.push(info);
                break;
            }
        }
    }
    return out;
}

export interface ProbeMineOptions {
    /** 记录端口 / 配置端口都没命中时，做一次有界端口扫描兜底（缺省 false：轮询热路径不扫） */
    scan?: boolean;
    timeoutMs?: number;
    scanBudgetMs?: number;
    fetchInfo?: (port: number, timeoutMs: number) => Promise<DiyAppInfo>;
    range?: { from: number; to: number } | null;
}

/**
 * 本数据根在跑的实例（`app.port` 只给**候选端口**，身份靠探活回包判）。
 *
 * 返回 null = 没找到（文件缺失 / 端口上没人 / 那个端口是别人的）。调用方**不能**把这个
 * 结果当「端口空闲」用 —— 端口可能被别的实例占着，那是 probe 的 `other`。
 */
export async function probeMine(
    config: DiyConfig,
    opts: ProbeMineOptions = {},
): Promise<{ pid: number; port: number; home: string } | null> {
    const fetchImpl = opts.fetchInfo ?? fetchInfo;
    const timeoutMs = opts.timeoutMs ?? 1500;
    const candidates = new Set<number>();
    const port = await readPortFile(config.portFile);
    if (port !== null) candidates.add(port);
    if (config.port > 0) candidates.add(config.port);
    for (const candidate of candidates) {
        const result = await probe(candidate, config.home, timeoutMs, fetchImpl);
        if (result.kind !== 'mine' || result.info === undefined) continue;
        const info = result.info;
        if (info.port === null) continue;
        return { pid: info.pid, port: info.port, home: info.home };
    }
    if (opts.scan !== true) return null;
    const found = await findHomeInstances([config.home], {
        ports: [...candidates],
        portFiles: false,
        scan: true,
        ...(opts.scanBudgetMs === undefined ? {} : { budgetMs: opts.scanBudgetMs }),
        ...(opts.range === undefined ? {} : { range: opts.range }),
        fetchInfo: fetchImpl,
    });
    for (const info of found) {
        if (info.port === null) continue;
        return { pid: info.pid, port: info.port, home: info.home };
    }
    return null;
}
