// export-guard.ts —— 外送出口的**熔断**（##110，2026-12-15）。
//
// 为什么要有（2026-12-15 真机）：Langfuse 配额超限后 OTLP 端点回 403，没有这道闸的后果是：
//   · trace 外送**每一批**都先写 spool、发失败又删不掉 → spool 3 小时顶满 200 批，
//     每来一批丢最老一条 + 刷一行 `[spool] spool 超上限…`（3 小时 200 行）；
//   · 应用日志外送由 OTLP exporter 自己重试 / 刷 diag；
//   · 用户看不到「外送其实早就停了」—— 只看到日志被刷爆。
// 用户的裁决（2026-12-15）：「出错几次后应该挂起对应服务，服务处显示异常，按服务的种类重要性
// 看要不要通知用户 —— 这个是监控服务，不应该干扰普通用户，只在服务处挂错误、暂停服务即可」。
//
// 语义（一个出口一个 guard）：
//   · 永久拒绝（HTTP 4xx，408 / 429 除外）：**一次**就挂起 —— 同一个请求重试一百次也是 403；
//   · 暂态失败（网络 / 5xx / 超时）：连续 `maxFailures`（缺省 3）次挂起；
//   · 挂起期间 `allow()` = false：调用方**不发、不写 spool**，也不该再喊日志；
//   · 冷却（`cooldownMs`，缺省 10 分钟）到点 `allow()` 放行一次**试探**：成功即恢复，
//     失败继续挂起（再等一个冷却）。这就是「恢复条件明确」。
//   · 状态只在**迁移**时喊一句（挂起 / 恢复），探测失败不吵。
//   · 重要性：外送出口都是**监控类**（`importance: 'monitor'`）—— 挂起只落「服务处」状态，
//     不向用户发通知（提示优先级 N3，见 level/level.md）。
//
// 状态存在进程内存里（注册表按 `home` 分开，测试与多实例互不串），进程重启即重置。

import { localISOString } from '@diy-agent/time';

export type ExportSignal = 'traces' | 'logs';

/** 出口健康：`ok` = 正常外送；`suspended` = 已挂起（暂停发送） */
export type ExportHealth = 'ok' | 'suspended';

/** 服务种类重要性：`monitor` = 监控类（挂起**不通知用户**，只在服务处显示） */
export type ExportImportance = 'monitor' | 'functional';

/** 服务处显示的一行（`services.list` 的 `exports`；形状与 protocol 的 `ExportStatusSchema` 一致） */
export interface ExportStatus {
    /** 出口身份：`<signal>:<name>`（如 `traces:langfuse`） */
    readonly id: string;
    readonly signal: ExportSignal;
    /** 后端名（`langfuse` / `env` / `home`…，见 ./otlp 的 `otlpExportsOf`） */
    readonly name: string;
    readonly endpoint: string;
    readonly health: ExportHealth;
    /** 连续失败次数（成功一次即清零） */
    readonly consecutiveFailures: number;
    /** 挂起时刻（ISO）；没挂起 = null */
    readonly since: string | null;
    /** 挂起原因（最后一次失败的一句话；没挂起 = null） */
    readonly message: string | null;
    /** 挂起多久后放一次试探（毫秒） */
    readonly cooldownMs: number;
    readonly importance: ExportImportance;
}

export interface ExportGuardOptions {
    /** 数据根（注册表的键：同一个进程里可以有多个根） */
    readonly home: string;
    readonly signal: ExportSignal;
    readonly name: string;
    readonly endpoint: string;
    /** 暂态失败连续几次挂起（组合根传 3） */
    readonly maxFailures: number;
    /** 挂起多久后放一次试探（组合根传 10 分钟） */
    readonly cooldownMs: number;
    /** 服务种类重要性（缺省 monitor：不通知用户） */
    readonly importance?: ExportImportance;
    /** 说一句人话（缺省静默；装配层传 boot 日志）。只在状态**迁移**（挂起 / 恢复）时喊 */
    readonly log?: (level: 'info' | 'warn', message: string, detail?: Record<string, unknown>) => void;
    /** 现在几点（测试注入） */
    readonly now?: () => number;
}

export const DEFAULT_MAX_FAILURES = 3;
export const DEFAULT_COOLDOWN_MS = 10 * 60_000;

/** 一次失败的回执：调用方据此决定「这一批还要不要留着 / 要不要删」 */
export interface FailureVerdict {
    /** 这次失败是不是永久性的（4xx，408 / 429 除外） */
    readonly permanent: boolean;
    /** 处理完之后这个出口是不是挂起中 */
    readonly suspended: boolean;
    /** 这一次失败**新进入**挂起（用于「只喊一次」的调用方） */
    readonly newlySuspended: boolean;
}

/**
 * 从错误里认 HTTP 状态码。
 *
 * 两处形状：我们自己的 `HttpExportError`（带 `status`）；OTel SDK 的 `OTLPExporterError`
 * 把状态码放在 `code` 上（实测 `code = 403`、`data` = 响应正文）。都没有就看消息里的
 * `HTTP 403` / `status 403` 兜底。
 */
export function statusOfExportError(error: unknown): number | undefined {
    if (error === null || error === undefined) return undefined;
    const any = error as { status?: unknown; code?: unknown; message?: unknown };
    if (typeof any.status === 'number') return any.status;
    if (typeof any.code === 'number' && any.code >= 400 && any.code < 600) return any.code;
    const message = typeof any.message === 'string' ? any.message : String(error);
    const hit = /(?:\bHTTP\b|\bstatus\b|\bcode\b)\s*[:=]?\s*(\d{3})\b/i.exec(message);
    if (hit !== null) {
        const n = Number.parseInt(hit[1] as string, 10);
        if (n >= 400 && n < 600) return n;
    }
    return undefined;
}

/** 永久拒绝 = 4xx 里「重试也不会变」的那些（408 超时、429 限流不算） */
export function isPermanentExportError(error: unknown): boolean {
    const status = statusOfExportError(error);
    if (status === undefined) return false;
    return status >= 400 && status < 500 && status !== 408 && status !== 429;
}

/** 错误 → 一句话（挂起原因显示在服务处；太长截断） */
function describeError(error: unknown): string {
    // 失败回执偶尔不带 error（ExportResult 只有 code）—— 不写「undefined」给人看
    if (error === undefined || error === null) return '外送失败（没有错误信息）';
    const raw =
        error instanceof Error
            ? error.message
            : typeof error === 'object' && 'message' in error
              ? String((error as { message: unknown }).message)
              : String(error);
    const one = raw.replace(/\s+/g, ' ').trim();
    const status = statusOfExportError(error);
    const withStatus = status !== undefined && !/\b\d{3}\b/.test(one) ? `HTTP ${String(status)} ${one}` : one;
    return withStatus.length > 240 ? `${withStatus.slice(0, 237)}…` : withStatus;
}

/** 一个外送出口的熔断器 */
export class ExportGuard {
    readonly home: string;
    readonly signal: ExportSignal;
    readonly name: string;
    readonly endpoint: string;
    readonly cooldownMs: number;
    readonly importance: ExportImportance;
    private readonly maxFailures: number;
    private readonly log: (level: 'info' | 'warn', message: string, detail?: Record<string, unknown>) => void;
    private readonly now: () => number;
    private failures = 0;
    private suspendedAt: number | null = null;
    private suspendedSince: string | null = null;
    private reason: string | null = null;

    constructor(options: ExportGuardOptions) {
        this.home = options.home;
        this.signal = options.signal;
        this.name = options.name;
        this.endpoint = options.endpoint;
        this.maxFailures = options.maxFailures;
        this.cooldownMs = options.cooldownMs;
        this.importance = options.importance ?? 'monitor';
        this.log = options.log ?? (() => undefined);
        this.now = options.now ?? Date.now;
    }

    get id(): string {
        return `${this.signal}:${this.name}`;
    }

    /**
     * 这次能不能发。
     *
     * 挂起中：冷却没到 → false（这次不发、不写 spool）；冷却到了 → true（放一次试探，
     * 失败会在 `recordFailure` 里把冷却重新计起）。
     */
    allow(): boolean {
        if (this.suspendedAt === null) return true;
        return this.now() - this.suspendedAt >= this.cooldownMs;
    }

    /** 发成功了：清零计数，挂起中则恢复 */
    recordSuccess(): void {
        const wasSuspended = this.suspendedAt !== null;
        this.failures = 0;
        this.suspendedAt = null;
        this.suspendedSince = null;
        this.reason = null;
        if (wasSuspended) {
            this.log('info', '外送出口已恢复', { id: this.id, endpoint: this.endpoint });
        }
    }

    /** 发失败了：计数 / 挂起（永久拒绝一次即挂起；暂态连续 maxFailures 次） */
    recordFailure(error: unknown): FailureVerdict {
        const permanent = isPermanentExportError(error);
        const wasSuspended = this.suspendedAt !== null;
        this.failures += 1;
        this.reason = describeError(error);
        const shouldSuspend = permanent || this.failures >= this.maxFailures;
        if (shouldSuspend) {
            // 冷却从「这次失败」重新算起（试探失败 → 再等一个冷却）
            this.suspendedAt = this.now();
            this.suspendedSince = localISOString(new Date(this.suspendedAt));
            if (!wasSuspended) {
                this.log('warn', '外送出口已挂起（暂停发送，冷却后再试）', {
                    id: this.id,
                    endpoint: this.endpoint,
                    reason: this.reason,
                    permanent,
                    consecutiveFailures: this.failures,
                    cooldownMs: this.cooldownMs,
                    // 监控类：只在服务处显示，不打扰用户
                    importance: this.importance,
                });
            }
        }
        return {
            permanent,
            suspended: this.suspendedAt !== null,
            newlySuspended: !wasSuspended && this.suspendedAt !== null,
        };
    }

    /** 服务处显示的一行 */
    status(): ExportStatus {
        return {
            id: this.id,
            signal: this.signal,
            name: this.name,
            endpoint: this.endpoint,
            health: this.suspendedAt === null ? 'ok' : 'suspended',
            consecutiveFailures: this.failures,
            since: this.suspendedSince,
            message: this.reason,
            cooldownMs: this.cooldownMs,
            importance: this.importance,
        };
    }
}

// ── 注册表（服务处读它；按 home 分开）─────────────────────────────────────────

const registry = new Map<string, Map<string, ExportGuard>>();

/** 登记一个出口的 guard（装配时建好就登记；同一 id 重登记则替换） */
export function registerExportGuard(home: string, guard: ExportGuard): void {
    let byId = registry.get(home);
    if (byId === undefined) {
        byId = new Map();
        registry.set(home, byId);
    }
    byId.set(guard.id, guard);
}

/** 取一个出口的 guard（启动补发 / 装配层用；没有 = 还没建） */
export function exportGuardOf(home: string, signal: ExportSignal, name: string): ExportGuard | undefined {
    return registry.get(home)?.get(`${signal}:${name}`);
}

/** 服务处用：这个数据根下全部出口的状态（稳定顺序：按 id 字典序，`logs:*` 在 `traces:*` 前） */
export function listExportStatuses(home: string): ExportStatus[] {
    const byId = registry.get(home);
    if (byId === undefined) return [];
    return [...byId.values()].map((guard) => guard.status()).sort((a, b) => a.id.localeCompare(b.id));
}

/** 测试用：清掉注册表（不给 home = 全清） */
export function resetExportGuards(home?: string): void {
    if (home === undefined) registry.clear();
    else registry.delete(home);
}
