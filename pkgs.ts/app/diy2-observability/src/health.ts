// health.ts —— 「这台实例现在健不健康、慢在哪」的一句话答案（u56）。
//
// 为什么要有它（2026-12-11 真机教训）：
//   会话日志被观测数据灌到 1.5GB，事件循环每步冻结 6~9 秒，而**界面上什么都看不出来** ——
//   指标只有 lag（事后才知道**慢过**），没有任何一条说「慢是日志涨出来的」。
//   所以这里做两件事：
//     ① 把「数据占了多少」变成指标与判定（sessions / trace / request / profile …）；
//     ② 给一份**结论式**报告：verdict + 逐条 finding（带 hint）+ 最慢的几项。
//   bot 不需要读仪表盘，读这份 JSON 就够（`GET /api/health`）。
//
// 分层（重要）：这里只做**采集与判断**，不做展示。
//   展示与告警放外部（Prometheus / Grafana / dev 面板）—— 业务进程自己卡住时自己看不见。
//
// 成本纪律：所有读盘走 footprint 的 15 秒缓存；`/metrics` 与 `/api/health` 都吃同一份，
// 不让「观测」变成新的热路径（这正是这次事故的形状）。

import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { STORM_BAD_COUNT, STORM_WARN_COUNT, type StormStats } from './boot-history';
import type { MaintenanceJobStats } from '@diy-agent/diy2-maintenance';
import { traceRotateOf } from './trace';

/** 系统维护任务（启动 / 定时的清理）最近一次超过这个耗时就是 warn；再高一档是 bad */
export const MAINTENANCE_WARN_MS = 1_000;
export const MAINTENANCE_BAD_MS = 5_000;

/** 目录体积快照（缺键 = 该目录不存在） */
export interface FootprintEntry {
    readonly kind: string;
    readonly bytes: number;
    readonly files: number;
    /** 单个最大文件（sessions 的「哪个 bot 的日志最胖」就靠它） */
    readonly largest?: { readonly name: string; readonly bytes: number };
}

export interface Footprint {
    readonly at: number;
    readonly entries: readonly FootprintEntry[];
    readonly totalBytes: number;
}

/**
 * 各类数据的预算（字节）。**超了是 warn，不是自动删** —— 删数据要人拍板。
 *
 * 没有 `sessions` 这一项了（2026-12-12，u258）：会话日志已退役（运行时只读写 `bot_messages`），
 * 磁盘上剩下的 `sessions/` 只是升级前留下的**历史备份**，归「不定期清」管，不再判预算
 * —— 否则一条永远超标的告警会盖住真正的异常。
 *
 * trace 这一项不写死：由轮转配置推导（`maxBytes × (maxFiles + 1) × maxDays`，
 * 与 `traceRotateOf` 同一真源）。曾写死 64MB（按「留 5 份」估的），而默认轮转口径是
 * 10MB × 6 份 × 14 天 —— 真机上一个 96MB 的目录被判 bad，其实完全在轮转上限内（2026-12-17）。
 * 没开按大小滚 / 不限天数时退回旧值（无从算上限）。
 */
function traceBudgetBytes(env: NodeJS.ProcessEnv = process.env): number {
    const rotate = traceRotateOf(env);
    if (rotate.maxBytes <= 0 || rotate.maxDays <= 0) return 64 * 1024 * 1024;
    return rotate.maxBytes * (rotate.maxFiles + 1) * rotate.maxDays;
}

export const DATA_BUDGETS = {
    /** trace 目录合计（= 轮转配置的最坏上限，见 traceBudgetBytes） */
    trace: traceBudgetBytes(),
    /** raw 请求原件（含完整 prompt，保留期另算） */
    request: 512 * 1024 * 1024,
    /** CPU profile（一份几十 MB，无上限时会堆到几百 MB） */
    profile: 256 * 1024 * 1024,
    /** OTLP spool */
    spool: 32 * 1024 * 1024,
    /** 整个数据根里「观测类」合计 */
    total: 2 * 1024 * 1024 * 1024,
} as const;

const CACHE_MS = 15_000;

/** 目录清单（kind → 相对于数据根的路径） */
const DIRS: readonly { kind: string; path: string; budget: number | undefined; recursive?: boolean }[] = [
    // sessions：历史备份，不判预算（见 `DATA_BUDGETS` 的注释）
    { kind: 'sessions', path: 'sessions', budget: undefined },
    { kind: 'trace', path: join('log', 'trace'), budget: DATA_BUDGETS.trace },
    { kind: 'request', path: join('log', 'request'), budget: DATA_BUDGETS.request },
    { kind: 'profile', path: join('log', 'profile'), budget: DATA_BUDGETS.profile },
    // spool 按出口分子目录（spool/<出口名>/<批次>）—— 只读第一层会把 199 个积压报成 0（2026-12-24）
    { kind: 'spool', path: join('log', 'trace', 'spool'), budget: DATA_BUDGETS.spool, recursive: true },
    // backup / migration 是一次性死数据：不单独判（否则天天红），只在 total 里体现
    { kind: 'backup', path: 'backup', budget: undefined },
    { kind: 'migration', path: 'migration', budget: undefined },
];

/**
 * 跨调用共享的缓存，**按数据根分开**（测试里用 `resetFootprintCache()` 清）。
 *
 * 为什么按 home 分而不是一个全局变量：同一个进程里换数据根的场景是存在的
 * （测试、以及 `diy traces … --home <dir>` 这类本地命令），一个全局缓存会把
 * A 根的体积报给 B 根 —— 这种错**看起来完全正常**，最难发现。
 */
const cache = new Map<string, Footprint>();

export function resetFootprintCache(): void {
    cache.clear();
}

/**
 * 各类数据的预算（`kind → bytes`），**只含给了预算的**。
 * `backup` / `migration` 是一次性死数据，不单独判（只在合计里体现）—— 见 `DIRS`。
 */
export function budgetsByKind(): ReadonlyMap<string, number> {
    const out = new Map<string, number>();
    for (const dir of DIRS) {
        if (dir.budget !== undefined) out.set(dir.kind, dir.budget);
    }
    return out;
}

/** 某个目录的字节 / 文件数 / 最大文件；不存在或读不动就返回 undefined */
function dirEntryOf(kind: string, dir: string, recursive = false): FootprintEntry | undefined {
    let names: string[];
    try {
        // sync-io-ok: 15 秒缓存后的低频采集（/metrics 被抓取时才会走到），不在事件流热路径
        names = readdirSync(dir);
    } catch {
        return undefined;
    }
    let bytes = 0;
    let files = 0;
    let largest: { name: string; bytes: number } | undefined;
    const visit = (current: string, list: readonly string[], depth: number): void => {
        for (const name of list) {
            const full = join(current, name);
            let info: ReturnType<typeof statSync>;
            try {
                // sync-io-ok: 同上（只 stat；递归只给 spool 这类带子目录的小目录开，限深度 4 防环）
                info = statSync(full);
            } catch {
                continue;
            }
            if (info.isDirectory()) {
                if (!recursive || depth >= 4) continue;
                try {
                    visit(full, readdirSync(full), depth + 1);
                } catch {
                    /* 读不动就跳过这一支 */
                }
                continue;
            }
            if (!info.isFile()) continue;
            bytes += info.size;
            files += 1;
            if (largest === undefined || info.size > largest.bytes) largest = { name, bytes: info.size };
        }
    };
    visit(dir, names, 0);
    return { kind, bytes, files, ...(largest === undefined ? {} : { largest }) };
}

/**
 * 数据根的体积快照（15 秒缓存）。
 *
 * 为什么缓存：`/metrics` 可能被 Prometheus 每 15 秒抓一次，`/api/health` 还会被 bot 按需打；
 * 每次都全目录 readdir + stat，观测自己就成了热路径 —— 这个错误 2026-12-11 刚踩过一次。
 */
export function footprintOf(home: string, options: { readonly refresh?: boolean } = {}): Footprint {
    const now = Date.now();
    const hit = cache.get(home);
    if (!options.refresh && hit !== undefined && now - hit.at < CACHE_MS) return hit;
    const entries: FootprintEntry[] = [];
    for (const dir of DIRS) {
        const entry = dirEntryOf(dir.kind, join(home, dir.path), dir.recursive === true);
        if (entry !== undefined) entries.push(entry);
    }
    // spool 在 trace 目录里面：合计时别重复算（trace 那条已经含了它）
    const totalBytes = entries
        .filter((entry) => entry.kind !== 'spool')
        .reduce((sum, entry) => sum + entry.bytes, 0);
    const footprint: Footprint = { at: now, entries, totalBytes };
    cache.set(home, footprint);
    return footprint;
}

/**
 * 容器 span：时长 = 子步骤之和，永远最"慢"，却指不出任何可行动的东西。
 * （界面的「最慢项」也按同一判据排掉它们，见 `app.ts::slowestSpansOf`）
 */
const CONTAINER_SPANS = new Set(['diy2.turn', 'diy2.step']);

/** 上游等待：慢的不是这台实例，而是外面（模型 / 网络） */
const UPSTREAM_SPANS = new Set(['diy2.llm.request', 'diy2.llm.stream']);

export function isContainerSpan(name: string): boolean {
    return CONTAINER_SPANS.has(name);
}

export function isUpstreamSpan(name: string): boolean {
    return UPSTREAM_SPANS.has(name);
}

export type HealthLevel = 'ok' | 'warn' | 'bad';

export interface HealthCheck {
    readonly level: HealthLevel;
    /** 哪一项（`lag` / `sessions` / `db` …）—— 机器可读 */
    readonly what: string;
    /** 一句话读数 */
    readonly detail: string;
    /** 人/ bot 下一步该看什么（只在非 ok 时给） */
    readonly hint?: string;
}

export interface SlowItem {
    readonly name: string;
    readonly ms: number;
    readonly at?: string;
    readonly traceId?: string;
    /** 一句话摘要（`diy2.tool.brief`：那一步在干嘛）—— 本地落盘 strip 正文后仍能看出慢的是什么调用 */
    readonly brief?: string;
}

export interface HealthReport {
    readonly verdict: HealthLevel;
    readonly at: number;
    readonly checks: readonly HealthCheck[];
    readonly data: Footprint;
    /** 最慢的几项（来自内存 span 环；没有 trace 时为空） */
    readonly slowest: readonly SlowItem[];
}

export interface HealthInput {
    readonly footprint: Footprint;
    /**
     * 事件循环延迟快照（**毫秒** —— 直接传 `loop-lag` 的快照）。
     *
     * 单位写进字段名：`healthOf` 的判据 / 文案都按**秒**（与 `/metrics` 的
     * `diy2_event_loop_lag_*` 同量纲，见 `prom-metrics.ts`）；2026-12-24 踩过
     * 「调用方把毫秒快照当秒传 → 84ms 被报成 84.35s / bad」的坑，所以不再叫 `lag`。
     */
    readonly lagMs?: { readonly max: number; readonly mean: number; readonly cpuRatio: number } | undefined;
    readonly dbBytes?: number | undefined;
    /**
     * 进程已经跑了多久（毫秒）。启动那一两秒里装配会同步卡一下（真机实测 1.06s），
     * 那是**启动尖峰**、不是故障 —— 不给这个数就只能把它当故障报出去。
     */
    readonly uptimeMs?: number | undefined;
    readonly rssBytes?: number | undefined;
    readonly slowest?: readonly SlowItem[] | undefined;
    /**
     * 启动史窗口统计（`./boot-history` 算好传进来）。
     *
     * 为什么要进健康报告：2026-12-12 那次「每 21 秒被杀一次」，日志里只有 11 条关闭行，
     * 界面上一切正常 —— 唯一能看见这件事的地方就是「最近 10 分钟启动了几次」。
     */
    readonly restarts?: StormStats | undefined;
    /**
     * 系统维护任务（`./maintenance` 的 memory 账本）。
     *
     * 为什么单独进健康报告：启动后同一 tick 里同步跑的清理（retention sweep 实测 14.8s）
     * 在 lag 上是**启动尖峰**，会被 `uptimeMs < 60s` 那条抹成 ok —— 最该看见的事反而被忽略。
     */
    readonly maintenance?: readonly MaintenanceJobStats[] | undefined;
}

function mb(bytes: number): string {
    return `${(bytes / 1_048_576).toFixed(0)}MB`;
}

/** 纯函数：给一堆读数 → 结论 + 逐条 finding（可测，不碰 IO） */
export function healthOf(input: HealthInput): HealthReport {
    const checks: HealthCheck[] = [];
    const { footprint, lagMs } = input;

    // 启动风暴排在 lag 之前：它比「慢」更该先被看见 —— 慢可能是症状，重启才是病因。
    // 阈值与 `./boot-history` 同源（那里也负责落盘与读盘），这里只做判断。
    const restarts = input.restarts;
    if (restarts !== undefined && restarts.count >= STORM_WARN_COUNT) {
        const minutes = Math.round(restarts.windowMs / 60_000);
        const uptime =
            restarts.avgUptimeMs === undefined ? '' : `，平均存活 ${(restarts.avgUptimeMs / 1000).toFixed(1)}s`;
        // 判据看**形状**，不只看次数：手动 `--restart` 三次（十分钟内、每次活了几分钟）是 warn；
        // 「上一任根本没活过 60s」才是 bad —— 只有 keepalive / 循环脚本会这样。
        const bursting = restarts.avgUptimeMs !== undefined && restarts.avgUptimeMs < 60_000;
        checks.push({
            level: bursting || restarts.count >= STORM_BAD_COUNT ? 'bad' : 'warn',
            what: 'restarts',
            detail: `最近 ${String(minutes)} 分钟启动 ${String(restarts.count)} 次${uptime}`,
            hint:
                bursting
                    ? '每次都没活过一分钟：有外部 keepalive 在循环拉起（launchd job / 定时任务 / while 循环）。' +
                      '`diy ops health` 会列出可疑的 launchd job（拆法：launchctl bootout <domain>/<label>）—— 拆它，比继续重启更快'
                    : '如果不是你自己刚 restart 过几次，值得查一下是谁在重启（`diy ops health` 会列出可疑的 launchd job）',
        });
    }

    if (lagMs !== undefined) {
        // 入参是毫秒（loop-lag 的采样值），判据与文案按秒：0.5s 以上算 bad（真机上 6~9s 的
        // 冻结那次是这个量级）；0.1s 起提醒（Mac 上负载高时常见）。
        const maxSeconds = lagMs.max / 1000;
        const meanSeconds = lagMs.mean / 1000;
        const measured: HealthLevel = maxSeconds >= 0.5 ? 'bad' : maxSeconds >= 0.1 ? 'warn' : 'ok';
        // 启动 60 秒内的尖峰不算故障：装配期（开库迁移、全房间重写）本来就同步卡一下，
        // 而它恰好落在 lag 的第一个汇总窗口里 —— 真机上刚起来的实例因此显示 verdict=bad，
        // 这正是「第一次看健康面板就被告知坏了」的来源。
        const warming = input.uptimeMs !== undefined && input.uptimeMs < 60_000;
        const level: HealthLevel = warming && measured !== 'ok' ? 'ok' : measured;
        const warmNote = warming ? `（刚启动 ${Math.round((input.uptimeMs ?? 0) / 1000)}s，启动尖峰不计）` : '';
        checks.push({
            level,
            what: 'lag',
            detail: `事件循环最大延迟 ${maxSeconds.toFixed(2)}s（均值 ${meanSeconds.toFixed(3)}s，CPU 占比 ${(lagMs.cpuRatio * 100).toFixed(0)}%）${warmNote}`,
            ...(level === 'ok'
                ? {}
                : {
                      hint:
                          lagMs.cpuRatio >= 0.5
                              ? '延迟与 CPU 同高 → 是本进程自己在算重活（先看下面的最慢项）'
                              : 'CPU 不高却在等 → 多半是同步 IO / 系统层面的停顿（看最慢项与磁盘）',
                  }),
        });
    }

    // 系统维护任务（2026-12-18）：定时 / 手动触发后台任务调度器（./maintenance）跑的清理如果
    // 耗时很长，**进程内**的那些会占着事件循环（实测 14.8s）。这里**不看 uptime**：它说的正是
    // 刚启动那一下（startup 晚期才跑的第一次自动运行）。
    // 子进程里跑的任务（offMainLoop）不占主循环：只看失败，耗时只进 /metrics 与观测页。
    for (const job of input.maintenance ?? []) {
        // 手动「停止」记成 cancelled：不算故障（是用户主动停的），也不按「慢」报
        if (job.lastStatus === 'cancelled') continue;
        if (!job.lastOk) {
            checks.push({
                level: 'warn',
                what: 'maintenance',
                detail: `系统维护任务 ${job.job} 最近一次失败${job.lastSummary === undefined ? '' : `：${job.lastSummary}`}`,
                hint: '看日志里的「维护任务失败：<标题>」那行 / 设置→维护任务页的运行记录；失败不挡启动，但没清掉的东西会越积越多',
            });
            continue;
        }
        if (job.offMainLoop === true) continue;
        if (job.lastDurationMs < MAINTENANCE_WARN_MS) continue;
        checks.push({
            level: job.lastDurationMs >= MAINTENANCE_BAD_MS ? 'bad' : 'warn',
            what: 'maintenance',
            detail: `系统维护任务 ${job.job} 最近一次耗时 ${(job.lastDurationMs / 1000).toFixed(1)}s${job.lastSummary === undefined ? '' : `（${job.lastSummary}）`} —— 进程内任务，耗时会占事件循环 / 磁盘`,
            hint: '看它对不对得上同时间的 lag 尖峰；耗时可看 /metrics 的 diy2_maintenance_job_duration_seconds 或 dev 观测页的「维护任务耗时」图',
        });
    }

    for (const entry of footprint.entries) {
        const budget = DIRS.find((dir) => dir.kind === entry.kind)?.budget;
        if (budget === undefined) continue;
        const ratio = entry.bytes / budget;
        const level: HealthLevel = ratio >= 1 ? 'bad' : ratio >= 0.75 ? 'warn' : 'ok';
        // 只在需要说的时候出现，避免 7 条 ok 把真正的警告淹掉
        if (level === 'ok') continue;
        checks.push({
            level,
            what: entry.kind,
            detail: `${entry.kind} 占 ${mb(entry.bytes)}（预算 ${mb(budget)}，${entry.files} 个文件）`,
            hint:
                entry.kind === 'profile'
                      ? 'profile 没有保留期，建议只留最近 N 份'
                      : '超预算的观测数据可以直接删（旁路，不影响业务数据）',
        });
    }


    if (footprint.totalBytes >= DATA_BUDGETS.total) {
        checks.push({
            level: footprint.totalBytes >= DATA_BUDGETS.total * 1.5 ? 'bad' : 'warn',
            what: 'data_total',
            detail: `观测类数据合计 ${mb(footprint.totalBytes)}（预算 ${mb(DATA_BUDGETS.total)}）`,
            hint: '先看下面哪一类最大；backup / migration 是一次性死数据',
        });
    }

    if (input.dbBytes !== undefined) {
        // **一直报**（含 ok）：库大小是每个人问「健康吗」时第一眼想看的数，
        // 只在超 1GB 时才出现等于常态下什么都没有。含 `-wal`（见 app.ts）。
        const gb = 1024 * 1024 * 1024;
        checks.push({
            level: input.dbBytes >= 2 * gb ? 'bad' : input.dbBytes >= gb ? 'warn' : 'ok',
            what: 'db',
            detail: `数据库 ${mb(input.dbBytes)}（含 -wal / -shm）`,
            ...(input.dbBytes >= gb ? { hint: '库本身不该这么胖：看是不是又有什么过程数据被写进了业务表' } : {}),
        });
    }

    if (input.rssBytes !== undefined && input.rssBytes >= 2 * 1024 * 1024 * 1024) {
        checks.push({
            level: input.rssBytes >= 3 * 1024 * 1024 * 1024 ? 'bad' : 'warn',
            what: 'rss',
            detail: `进程 RSS ${mb(input.rssBytes)}`,
            hint: '多半是「整份读进内存」的路径（日志 / 库 / 附件）',
        });
    }

    const slowest = input.slowest ?? [];
    // **分清「本机慢」与「等上游」**：`diy2.llm.request` 的时长主体是模型在算/在传，
    // 它慢不等于这台实例不健康（真机上一轮 7.3s 的模型请求被当成 bad，会把「实例健康」
    // 这个信号彻底污染）。容器 span（turn / step）同理 —— 它们的时长是子步骤之和。
    const local = slowest.filter((item) => !isContainerSpan(item.name) && !isUpstreamSpan(item.name));
    const upstream = slowest.filter((item) => isUpstreamSpan(item.name));
    const worst = local[0];
    if (worst !== undefined && worst.ms >= 1000) {
        checks.push({
            level: worst.ms >= 5000 ? 'bad' : 'warn',
            what: 'slow_span',
            detail: `本机最慢一项 ${worst.name} ${(worst.ms / 1000).toFixed(1)}s${worst.traceId === undefined ? '' : `（trace ${worst.traceId.slice(0, 8)}）`}${worst.brief === undefined ? '' : ` — ${worst.brief}`}`,
            hint: '点开界面的「执行」视图，或 `diy traces inspect --turn-id …` 看它这一步发了什么',
        });
    }
    const wait = upstream[0];
    if (wait !== undefined && wait.ms >= 8000) {
        checks.push({
            level: 'warn',
            what: 'llm_wait',
            detail: `等上游模型 ${(wait.ms / 1000).toFixed(1)}s（${wait.name}）`,
            hint: '这不是本机的耗时：看 provider 是否变慢 / 是否在重试；用户在等，值得知道',
        });
    }

    const verdict: HealthLevel = checks.some((check) => check.level === 'bad')
        ? 'bad'
        : checks.some((check) => check.level === 'warn')
          ? 'warn'
          : 'ok';
    return { verdict, at: footprint.at, checks, data: footprint, slowest };
}

/** 一句话摘要（启动行 / CLI / bot 直接念给人听都用它） */
export function healthLine(report: HealthReport): string {
    // 先挑 bad 再挑第一个非 ok：`restarts` 恒在最前，不让一条 warn 把同报告的 bad（lag 6s /
    // 数据超预算）盖成一句话。
    const worst = report.checks.find((check) => check.level === 'bad') ?? report.checks.find((check) => check.level !== 'ok');
    if (worst === undefined) return `健康：ok（观测数据合计 ${mb(report.data.totalBytes)}）`;
    return `健康：${report.verdict} · ${worst.what} —— ${worst.detail}${worst.hint === undefined ? '' : `｜${worst.hint}`}`;
}
