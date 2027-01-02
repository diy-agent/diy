// go-usage.ts —— opencode-go 套餐限额（rolling / weekly / monthly）只读 meter。
//
// 为什么住这层：账号与 key 的真源都在 model.yaml（`@diy-agent/model-catalog`），
// 「按账号查用量」与 `modelOf` 是同一份目录的读者；界面只要读快照，不碰 key。
//
// 端点（#240 调研实测）：`GET https://opencode.ai/inference/go/v1/usage`，
// `Authorization: Bearer <该账号的 key>` →
// `{ usage: { rolling|weekly|monthly: { status, percent, resetsAt } } }`
// （rolling = 5 小时窗口，weekly / monthly 见 Console Go 文档）。
// 401 = key 不对；403 = 这把 key 的套餐不覆盖 Go（例如没订阅 / 只读权限不够）。
//
// 语义：**只读、零 token 成本**；按账号缓存 60s（不重复打上游）；一次失败**不丢上一次
// 成功的 meters**（stale-while-error：界面照旧显示上次的百分比，`error` 说明为什么没刷新）；
// 401/403/网络错都只影响单个账号，绝不抛给调用方。
//
// 不在本文件做的：429 响应里 `metadata.limitName / resetsAt` 的解析（那是请求失败话术，
// 归 provider 错误侧，见 `pkgs.ts/agent/agent/src/errors.ts`）。

import { listAccountStates, readAccountValue } from '@diy-agent/model-catalog';

import { modelHome } from './model-path';

export const GO_USAGE_URL = 'https://opencode.ai/inference/go/v1/usage';
export const GO_PROVIDER_ID = 'opencode-go';

export type GoLimitWindow = 'rolling' | 'weekly' | 'monthly';

export interface GoLimitMeter {
    status: 'ok' | 'rate-limited';
    /** 已用百分比（0~100） */
    percent: number;
    /** 重置时刻（ISO 8601 原文，展示侧按本地时区格式化） */
    resetsAt: string;
}

export type GoLimitMeters = Record<GoLimitWindow, GoLimitMeter>;

export interface GoUsageAccount {
    /** 账号名（model.yaml 的 name） */
    account: string;
    /** 上一次成功取到的三窗 meter（还没成功过 = 缺省） */
    meters?: GoLimitMeters;
    /** 上一次尝试的时刻（epoch ms） */
    checkedAt: number;
    /** 上一次失败的一句人话（成功 = 缺省） */
    error?: string;
}

export interface GoUsageSnapshot {
    provider: typeof GO_PROVIDER_ID;
    /** 这份快照算出来的时刻（epoch ms） */
    at: number;
    /** 缓存到期时刻（epoch ms）：界面可据此决定多久后再拉 */
    nextAt: number;
    accounts: GoUsageAccount[];
}

export interface GoUsageMonitorOptions {
    env?: NodeJS.ProcessEnv;
    fetch?: typeof globalThis.fetch;
    now?: () => number;
    /** 缓存时长（缺省 60s） */
    ttlMs?: number;
    /** 端点（测试可换） */
    url?: string;
    providerId?: string;
}

const DEFAULT_TTL_MS = 60_000;
const WINDOWS: readonly GoLimitWindow[] = ['rolling', 'weekly', 'monthly'];

function recordOf(value: unknown): Record<string, unknown> | undefined {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : undefined;
}

function meterOf(value: unknown): GoLimitMeter | undefined {
    const meter = recordOf(value);
    if (meter === undefined) return undefined;
    const status = meter['status'];
    const percent = meter['percent'];
    const resetsAt = meter['resetsAt'];
    if (status !== 'ok' && status !== 'rate-limited') return undefined;
    if (typeof percent !== 'number' || !Number.isFinite(percent) || percent < 0) return undefined;
    if (typeof resetsAt !== 'string' || resetsAt === '') return undefined;
    return { status, percent: Math.min(100, Math.round(percent)), resetsAt };
}

/**
 * 解析 `/usage` 回包。形状不认识 = undefined（不猜、不补 0 —— 0% 是「没用量」，不是「不知道」）。
 */
export function parseGoUsage(text: string): GoLimitMeters | undefined {
    let doc: unknown;
    try {
        doc = JSON.parse(text);
    } catch {
        return undefined;
    }
    const usage = recordOf(recordOf(doc)?.['usage']);
    if (usage === undefined) return undefined;
    const out = {} as Record<GoLimitWindow, GoLimitMeter>;
    for (const window of WINDOWS) {
        const meter = meterOf(usage[window]);
        if (meter === undefined) return undefined;
        out[window] = meter;
    }
    return out;
}

/** 上游错误体里的一句人话（`{ error: { type, message } }`；取不到就截一段原文） */
function errorTextOf(text: string): string {
    try {
        const err = recordOf(recordOf(JSON.parse(text))?.['error']);
        const message = err?.['message'];
        if (typeof message === 'string' && message.trim() !== '') return message.trim().slice(0, 160);
        const type = err?.['type'];
        if (typeof type === 'string' && type.trim() !== '') return type.trim();
    } catch {
        /* 不是 JSON：落回原文 */
    }
    const trimmed = text.trim().replace(/\s+/g, ' ');
    return trimmed.slice(0, 160);
}

function configuredAccountsOf(home: string, providerId: string): string[] {
    let states: ReturnType<typeof listAccountStates>;
    try {
        states = listAccountStates(home);
    } catch {
        return [];
    }
    for (const state of states) {
        if (state.providerId !== providerId) continue;
        return state.accounts.filter((item) => item.configured).map((item) => item.name);
    }
    return [];
}

class GoUsageMonitorImpl {
    private readonly env: NodeJS.ProcessEnv;

    private readonly fetchImpl: typeof globalThis.fetch;

    private readonly now: () => number;

    private readonly ttlMs: number;

    private readonly url: string;

    private readonly providerId: string;

    private cache: GoUsageSnapshot | undefined;

    private inflight: Promise<GoUsageSnapshot> | undefined;

    constructor(options: GoUsageMonitorOptions) {
        this.env = options.env ?? process.env;
        this.fetchImpl = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
        this.now = options.now ?? (() => Date.now());
        this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
        this.url = options.url ?? GO_USAGE_URL;
        this.providerId = options.providerId ?? GO_PROVIDER_ID;
    }

    async snapshot(options: { refresh?: boolean } = {}): Promise<GoUsageSnapshot> {
        const at = this.now();
        if (options.refresh !== true && this.cache !== undefined && at < this.cache.nextAt) return this.cache;
        if (this.inflight !== undefined) return this.inflight;
        const task = this.load().finally(() => {
            if (this.inflight === task) this.inflight = undefined;
        });
        this.inflight = task;
        return task;
    }

    private async load(): Promise<GoUsageSnapshot> {
        const at = this.now();
        const home = modelHome(this.env);
        const accounts = home === undefined ? [] : configuredAccountsOf(home, this.providerId);
        const previous = new Map((this.cache?.accounts ?? []).map((item) => [item.account, item] as const));
        const results = await Promise.all(
            accounts.map((account) => this.check(home as string, account, previous.get(account)?.meters, at)),
        );
        const snapshot: GoUsageSnapshot = {
            provider: GO_PROVIDER_ID,
            at,
            nextAt: at + this.ttlMs,
            accounts: results,
        };
        this.cache = snapshot;
        return snapshot;
    }

    private async check(
        home: string,
        account: string,
        lastMeters: GoLimitMeters | undefined,
        at: number,
    ): Promise<GoUsageAccount> {
        const keep = lastMeters === undefined ? {} : { meters: lastMeters };
        let key: string;
        try {
            key = readAccountValue(home, this.providerId, account, { env: this.env });
        } catch (cause) {
            return {
                account,
                ...keep,
                checkedAt: at,
                error: `取不到 key：${cause instanceof Error ? cause.message : String(cause)}`,
            };
        }
        try {
            const res = await this.fetchImpl(this.url, {
                method: 'GET',
                headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
            });
            const text = await res.text();
            if (!res.ok) {
                const detail = errorTextOf(text);
                return {
                    account,
                    ...keep,
                    checkedAt: at,
                    error: `HTTP ${String(res.status)}${detail === '' ? '' : `：${detail}`}`,
                };
            }
            const meters = parseGoUsage(text);
            if (meters === undefined) {
                return { account, ...keep, checkedAt: at, error: '回包形状不认识（不是 usage 三窗）' };
            }
            return { account, meters, checkedAt: at };
        } catch (cause) {
            return {
                account,
                ...keep,
                checkedAt: at,
                error: `请求失败：${cause instanceof Error ? cause.message : String(cause)}`,
            };
        }
    }
}

/**
 * opencode-go 限额 meter（按账号缓存，`snapshot({ refresh: true })` 可强制重查）。
 *
 * 进程内一份就够（server 装配时建一个）：它只读 model.yaml 与上游 `/usage`，不写任何东西。
 */
export class GoUsageMonitor {
    private readonly impl: GoUsageMonitorImpl;

    constructor(options: GoUsageMonitorOptions = {}) {
        this.impl = new GoUsageMonitorImpl(options);
    }

    snapshot(options?: { refresh?: boolean }): Promise<GoUsageSnapshot> {
        return this.impl.snapshot(options);
    }
}
