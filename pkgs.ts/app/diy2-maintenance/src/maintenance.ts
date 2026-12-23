// maintenance.ts —— 系统维护任务：受控、可见的后台任务调度器（#136）。
//
// 为什么要有它
//   2026-12-18 启动卡顿的根因是 listen 之后同一 tick 同步跑 startRetentionLoop() →
//   sweepExecutionRetention()（660MB 库实测 14.8s），把事件循环按停。用户给的方子：
//   系统维护类任务做成「后台任务列表」—— 配置页里看得见、能启动、能停止、有固定周期，
//   系统不忙时少批量慢慢做，必要时开 worker 做。
//
// 契约
//   · 每条维护任务实现 MaintenanceTaskDef（id / title / desc / 周期 / run(ctx)）；
//     新任务只要在 tasks 里注册一条，界面与 RPC 自动看见（同一份任务表）。
//   · 调度器负责：定时、手动运行、停止（AbortSignal）、忙时让路、运行记录。
//   · 启动时**不立刻跑**：每次自动运行都排在 initialDelayMs 之后（缺省 60s），
//     不挡 listen 后那几秒（启动卡顿的直接修复）。
//   · 系统忙（isBusy 为真）：定时触发最多让路 deferLimit 次（每次 deferMs），之后仍跑，
//     但任务自己在分片之间 pause() 让出事件循环并限速（不抢主进程）。
//
// 持久化（都在 <home>/ 下；读失败一律当缺省，不挡启动）
//   · maintenance.json      —— 每任务的开关 / 周期覆盖（配置页写它）
//   · maintenance-runs.json —— 每任务最近 keepRuns 次运行记录（重启后仍看得到「上次运行」）

import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export type MaintenanceTrigger = 'schedule' | 'manual';
export type MaintenanceRunStatus = 'ok' | 'error' | 'cancelled';

export interface MaintenanceRunSummary {
    /** 人读的一句话（成功摘要 / 什么都没做） */
    readonly summary: string;
    /** 结构化数字（条数 / 字节数…），界面按需展示 */
    readonly stats?: Readonly<Record<string, number>>;
}

export interface MaintenanceRunContext {
    /** 取消信号：「停止」或关服时触发；任务应在分片边界检查它 */
    readonly signal: AbortSignal;
    /** 本次运行生效的任务参数（开跑那一刻的快照；见 `MaintenanceTaskDef.params`） */
    readonly params: Readonly<Record<string, number>>;
    /** 系统此刻忙不忙（宿主注入：事件循环 lag / load） */
    isBusy(): boolean;
    /**
     * 分片之间调一次：**总是**让出事件循环；系统忙时在单次运行的预算内等它缓过来
     * （预算用完就只让出、不再等 —— 不会把任务永远卡住）。
     */
    pause(): Promise<void>;
    /** 更新当前进度（页面看得见） */
    progress(text: string): void;
}

/**
 * 任务可配的淘汰参数的声明（界面按它渲染输入框；值落在 maintenance.json 的 `params`）。
 *
 * 每条任务自己声明「淘汰几天 / 多少 GB 等」——调度器只管存与校验，不猜它们的含义。
 */
export interface MaintenanceParamDef {
    /** 参数键（存盘 / RPC 用） */
    readonly key: string;
    /** 人看的名字（如「保留天数」） */
    readonly label: string;
    /** 单位（如「天」「GB」） */
    readonly unit: string;
    /** 缺省值（沿用原策略的缺省） */
    readonly default: number;
    /** 下限（含；缺省 0） */
    readonly min?: number;
    /** 上限（含；缺省不限） */
    readonly max?: number;
}

export interface MaintenanceParamRow extends MaintenanceParamDef {
    /** 当前生效值（maintenance.json 覆盖过就是覆盖值） */
    readonly value: number;
}

/**
 * 任务的「这是啥」折叠说明（配置页上展开看）：清什么、动哪些表 / 字段 / 路径、范例。
 *
 * 为什么放任务契约里：每条任务自己最清楚自己动谁——宿主 / 界面不替它猜；
 * 界面只按这三段渲染（可折叠，默认收起）。
 */
export interface MaintenanceTaskDoc {
    /** 一段话：这条任务是干嘛的 / 边界（什么不摧） */
    readonly summary: string;
    /** 操作对象（每条一行：表.字段 / 文件路径模式 / 判据） */
    readonly targets: string[];
    /** 具体范例（什么会被清 / 什么不动） */
    readonly example: string;
}

export interface MaintenanceTaskDef {
    readonly id: string;
    readonly title: string;
    readonly desc: string;
    /** 可折叠的详细说明（「这是啥」）；缺省 = 不提供 */
    readonly doc?: MaintenanceTaskDoc;
    /** 缺省周期（小时）；可被 maintenance.json 覆盖 */
    readonly defaultIntervalHours: number;
    /** 缺省开不开（缺省 true） */
    readonly defaultEnabled?: boolean;
    /** 启动后首次自动运行的延迟（毫秒，缺省 60_000） */
    readonly initialDelayMs?: number;
    /** 可配的淘汰参数（如保留天数）；缺省 = 没有参数 */
    readonly params?: readonly MaintenanceParamDef[];
    run(ctx: MaintenanceRunContext): Promise<MaintenanceRunSummary>;
}

export interface MaintenanceRunRecord {
    readonly id: string;
    readonly trigger: MaintenanceTrigger;
    readonly startedAt: number;
    readonly endedAt: number;
    readonly durationMs: number;
    readonly status: MaintenanceRunStatus;
    readonly summary: string;
    readonly stats?: Readonly<Record<string, number>>;
}

export interface MaintenanceTaskRow {
    readonly id: string;
    readonly title: string;
    readonly desc: string;
    readonly enabled: boolean;
    readonly intervalHours: number;
    readonly defaultIntervalHours: number;
    readonly running: boolean;
    readonly startedAt: number | null;
    readonly trigger: MaintenanceTrigger | null;
    readonly progress: string | null;
    readonly nextRunAt: number | null;
    /** 可配参数（定义 + 当前值；界面按它渲染输入框） */
    readonly params: MaintenanceParamRow[];
    /** 「这是啥」折叠说明（summary / 动哪些表与路径 / 范例）；没写 = null */
    readonly doc: MaintenanceTaskDoc | null;
    readonly lastRun: MaintenanceRunRecord | null;
    /** 最近 N 次（新的在前） */
    readonly recentRuns: MaintenanceRunRecord[];
}

export interface MaintenanceTaskConfig {
    readonly enabled?: boolean;
    readonly intervalHours?: number;
    /** 参数覆盖（键见行里的 `params[].key`）；只给要改的那几个 */
    readonly params?: Readonly<Record<string, number>>;
}

export interface MaintenanceLog {
    info(message: string, meta?: Record<string, unknown>): void;
    warn(message: string, meta?: Record<string, unknown>): void;
}

export interface MaintenanceSchedulerOptions {
    readonly home: string;
    readonly tasks: readonly MaintenanceTaskDef[];
    /** 宿主注入的「系统忙」判据（缺省从不忙） */
    readonly isBusy?: () => boolean;
    readonly now?: () => number;
    readonly log?: MaintenanceLog;
    /** 定时触发撞上「忙」时每次延后多久（毫秒，调用方给 15s） */
    readonly deferMs: number;
    /** 最多让路几次（之后仍分批跑；调用方给 3） */
    readonly deferLimit: number;
    /** 单次运行里 pause() 因「忙」等待的总预算（毫秒，调用方给 20s） */
    readonly busyBudgetMs: number;
    /** 每任务保留多少条运行记录（调用方给 20） */
    readonly keepRuns: number;
}

export interface MaintenanceScheduler {
    /** 读配置 / 记录并排上第一次运行（幂等；不阻塞调用方：里面读文件是异步的） */
    start(): Promise<void>;
    /** 关服：清定时器 + 取消正在跑的任务 */
    stop(): void;
    list(): MaintenanceTaskRow[];
    /** 手动触发（异步执行，立即返回启动后的快照）；正在跑时抛错 */
    run(id: string, trigger: MaintenanceTrigger): MaintenanceTaskRow;
    /** 停止正在跑的任务（发取消信号；快照的 running 要等任务在分片边界收手后才变 false） */
    stopTask(id: string): MaintenanceTaskRow;
    /** 改开关 / 周期（写盘）；正在跑的那一次不受影响 */
    setConfig(id: string, patch: MaintenanceTaskConfig): Promise<MaintenanceTaskRow>;
}

const DEFAULT_INITIAL_DELAY_MS = 60_000;
export const DEFAULT_DEFER_MS = 15_000;
export const DEFAULT_DEFER_LIMIT = 3;
export const DEFAULT_BUSY_BUDGET_MS = 20_000;
export const DEFAULT_KEEP_RUNS = 20;

interface LiveRun {
    readonly id: string;
    readonly startedAt: number;
    readonly trigger: MaintenanceTrigger;
    progress: string | null;
    readonly abort: AbortController;
}

interface TaskState {
    readonly def: MaintenanceTaskDef;
    enabled: boolean;
    intervalHours: number;
    /** 当前生效的参数值（缺省来自 def.params；maintenance.json 覆盖） */
    params: Record<string, number>;
    nextRunAt: number | null;
    /** 连续因忙让路了几次（跑到一次就清零） */
    deferredCount: number;
    live: LiveRun | null;
    runs: MaintenanceRunRecord[];
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** 可取消的 sleep（abort 时立刻 resolve） */
function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
    if (ms <= 0 || signal.aborted) return Promise.resolve();
    return new Promise<void>((resolve) => {
        let timer: NodeJS.Timeout | undefined;
        const done = (): void => {
            if (timer !== undefined) clearTimeout(timer);
            signal.removeEventListener('abort', done);
            resolve();
        };
        timer = setTimeout(done, ms);
        timer.unref();
        signal.addEventListener('abort', done, { once: true });
    });
}

const yieldLoop = (): Promise<void> => new Promise<void>((resolve) => setImmediate(resolve));

const intervalMsOf = (hours: number): number => Math.max(1000, Math.round(hours * 60 * 60 * 1000));

export function createMaintenanceScheduler(options: MaintenanceSchedulerOptions): MaintenanceScheduler {
    const now = options.now ?? (() => Date.now());
    const isBusy = options.isBusy ?? (() => false);
    const deferMs = Math.max(1, options.deferMs);
    const deferLimit = Math.max(0, options.deferLimit);
    const busyBudgetMs = Math.max(0, options.busyBudgetMs);
    const keepRuns = Math.max(1, options.keepRuns);
    const log: MaintenanceLog = options.log ?? { info: () => undefined, warn: () => undefined };

    const configFile = join(options.home, 'maintenance.json');
    const runsFile = join(options.home, 'maintenance-runs.json');

    const states = new Map<string, TaskState>();
    for (const def of options.tasks) {
        states.set(def.id, {
            def,
            enabled: def.defaultEnabled !== false,
            intervalHours: def.defaultIntervalHours,
            params: Object.fromEntries((def.params ?? []).map((p) => [p.key, p.default] as const)),
            nextRunAt: null,
            deferredCount: 0,
            live: null,
            runs: [],
        });
    }

    let started = false;
    let disposed = false;
    let timer: NodeJS.Timeout | undefined;
    let runSeq = 0;
    /** 写盘串行（不 await 的调用方也不会互相覆盖） */
    let writeChain: Promise<void> = Promise.resolve();

    const enqueueWrite = (file: string, payload: string): void => {
        writeChain = writeChain
            .then(() => writeFile(file, payload, 'utf8'))
            .catch((error: unknown) => {
                log.warn('维护任务状态写盘失败', { file, error: errorText(error) });
            });
    };

    const persistConfig = (): void => {
        const tasks: Record<string, MaintenanceTaskConfig> = {};
        for (const state of states.values()) {
            tasks[state.def.id] = {
                enabled: state.enabled,
                intervalHours: state.intervalHours,
                ...(state.def.params !== undefined && state.def.params.length > 0
                    ? { params: { ...state.params } }
                    : {}),
            };
        }
        enqueueWrite(configFile, `${JSON.stringify({ tasks }, null, 2)}\n`);
    };

    const persistRuns = (): void => {
        const out: Record<string, MaintenanceRunRecord[]> = {};
        for (const state of states.values()) out[state.def.id] = state.runs;
        enqueueWrite(runsFile, `${JSON.stringify(out)}\n`);
    };

    const armTimer = (): void => {
        if (timer !== undefined) {
            clearTimeout(timer);
            timer = undefined;
        }
        if (disposed) return;
        let soonest: number | null = null;
        for (const state of states.values()) {
            if (!state.enabled || state.nextRunAt === null) continue;
            if (soonest === null || state.nextRunAt < soonest) soonest = state.nextRunAt;
        }
        if (soonest === null) return;
        const delay = Math.max(0, soonest - now());
        timer = setTimeout(() => {
            timer = undefined;
            tick();
        }, delay);
        timer.unref();
    };

    const paramRowsOf = (state: TaskState): MaintenanceParamRow[] =>
        (state.def.params ?? []).map((p) => ({ ...p, value: state.params[p.key] ?? p.default }));

    const rowOf = (state: TaskState): MaintenanceTaskRow => {
        const runs = state.runs;
        return {
            id: state.def.id,
            title: state.def.title,
            desc: state.def.desc,
            enabled: state.enabled,
            intervalHours: state.intervalHours,
            defaultIntervalHours: state.def.defaultIntervalHours,
            running: state.live !== null,
            startedAt: state.live?.startedAt ?? null,
            trigger: state.live?.trigger ?? null,
            progress: state.live?.progress ?? null,
            nextRunAt: state.enabled ? state.nextRunAt : null,
            params: paramRowsOf(state),
            doc: state.def.doc ?? null,
            lastRun: runs.length > 0 ? (runs[runs.length - 1] ?? null) : null,
            recentRuns: [...runs].reverse(),
        };
    };

    const stateOf = (id: string): TaskState => {
        const state = states.get(id);
        if (state === undefined)
            throw new Error(`没有这个维护任务：${id}`, { cause: { code: 'maintenance/unknown-task' } });
        return state;
    };

    const startRun = (state: TaskState, trigger: MaintenanceTrigger): void => {
        if (state.live !== null) {
            throw new Error(`维护任务正在运行：${state.def.title}（${state.def.id}）`, {
                cause: { code: 'maintenance/already-running' },
            });
        }
        const at = now();
        const id = `${state.def.id}-${String(at)}-${String(++runSeq)}`;
        const abort = new AbortController();
        state.live = { id, startedAt: at, trigger, progress: null, abort };
        if (trigger === 'schedule') {
            state.nextRunAt = at + intervalMsOf(state.intervalHours);
            armTimer();
        }

        let busySpent = 0;
        const ctx: MaintenanceRunContext = {
            signal: abort.signal,
            params: { ...state.params },
            isBusy,
            progress: (text: string) => {
                if (state.live?.id === id) state.live.progress = text;
            },
            pause: async () => {
                if (abort.signal.aborted) return;
                await yieldLoop();
                while (!abort.signal.aborted && isBusy() && busySpent < busyBudgetMs) {
                    const wait = Math.min(deferMs, busyBudgetMs - busySpent);
                    await sleepAbortable(wait, abort.signal);
                    busySpent += wait;
                }
            },
        };

        void (async () => {
            let status: MaintenanceRunStatus = 'ok';
            let summary = '';
            let stats: Readonly<Record<string, number>> | undefined;
            try {
                const out = await state.def.run(ctx);
                summary = out.summary;
                stats = out.stats;
                if (abort.signal.aborted) status = 'cancelled';
            } catch (error) {
                if (abort.signal.aborted) {
                    status = 'cancelled';
                    summary = `已停止（${errorText(error)}）`;
                } else {
                    status = 'error';
                    summary = errorText(error);
                }
            } finally {
                const endedAt = now();
                if (state.live?.id === id) state.live = null;
                const record: MaintenanceRunRecord = {
                    id,
                    trigger,
                    startedAt: at,
                    endedAt,
                    durationMs: Math.max(0, endedAt - at),
                    status,
                    summary,
                    ...(stats === undefined ? {} : { stats }),
                };
                state.runs = [...state.runs, record].slice(-keepRuns);
                persistRuns();
                if (status === 'ok') {
                    log.info(`维护任务完成：${state.def.title}`, {
                        id: state.def.id,
                        trigger,
                        durationMs: record.durationMs,
                        summary,
                        ...(stats === undefined ? {} : stats),
                    });
                } else if (status === 'cancelled') {
                    log.info(`维护任务已停止：${state.def.title}`, {
                        id: state.def.id,
                        durationMs: record.durationMs,
                        summary,
                    });
                } else {
                    log.warn(`维护任务失败：${state.def.title}`, {
                        id: state.def.id,
                        durationMs: record.durationMs,
                        error: summary,
                    });
                }
            }
        })();
    };

    const tick = (): void => {
        const at = now();
        for (const state of states.values()) {
            if (!state.enabled || state.nextRunAt === null || state.nextRunAt > at) continue;
            if (state.live !== null) {
                // 上一次还没跑完（理论上不该发生：开始时就排好下一次）：跳过这一次
                state.nextRunAt = at + intervalMsOf(state.intervalHours);
                continue;
            }
            if (isBusy() && state.deferredCount < deferLimit) {
                state.deferredCount += 1;
                state.nextRunAt = at + deferMs;
                log.info(`系统忙，维护任务延后：${state.def.title}（第 ${String(state.deferredCount)} 次）`, {
                    id: state.def.id,
                    deferMs,
                });
                continue;
            }
            state.deferredCount = 0;
            try {
                startRun(state, 'schedule');
            } catch (error) {
                log.warn(`维护任务启动失败：${state.def.title}`, { error: errorText(error) });
                state.nextRunAt = at + intervalMsOf(state.intervalHours);
            }
        }
        armTimer();
    };

    return {
        async start(): Promise<void> {
            if (started) return;
            started = true;
            try {
                const raw = JSON.parse(await readFile(configFile, 'utf8')) as {
                    tasks?: Record<string, MaintenanceTaskConfig>;
                };
                for (const [id, cfg] of Object.entries(raw.tasks ?? {})) {
                    const state = states.get(id);
                    if (state === undefined || cfg === null || typeof cfg !== 'object') continue;
                    if (typeof cfg.enabled === 'boolean') state.enabled = cfg.enabled;
                    if (
                        typeof cfg.intervalHours === 'number' &&
                        Number.isFinite(cfg.intervalHours) &&
                        cfg.intervalHours > 0
                    ) {
                        state.intervalHours = Math.round(cfg.intervalHours * 100) / 100;
                    }
                    // 参数值：只认声明过的键，越界 / 非数字忽略（坏配置回到缺省）
                    if (cfg.params !== undefined && typeof cfg.params === 'object') {
                        for (const [key, value] of Object.entries(cfg.params)) {
                            const def = (state.def.params ?? []).find((p) => p.key === key);
                            if (def === undefined || typeof value !== 'number' || !Number.isFinite(value)) continue;
                            if (value < (def.min ?? 0)) continue;
                            if (def.max !== undefined && value > def.max) continue;
                            state.params[key] = value;
                        }
                    }
                }
            } catch {
                /* 没有配置文件 / 坏了：用缺省 */
            }
            try {
                const raw = JSON.parse(await readFile(runsFile, 'utf8')) as Record<string, MaintenanceRunRecord[]>;
                for (const [id, list] of Object.entries(raw)) {
                    const state = states.get(id);
                    if (state === undefined || !Array.isArray(list)) continue;
                    state.runs = list.slice(-keepRuns);
                }
            } catch {
                /* 没有记录就是没有 */
            }
            if (disposed) return;
            const base = now();
            for (const state of states.values()) {
                state.nextRunAt = state.enabled ? base + (state.def.initialDelayMs ?? DEFAULT_INITIAL_DELAY_MS) : null;
            }
            armTimer();
        },
        stop(): void {
            disposed = true;
            if (timer !== undefined) {
                clearTimeout(timer);
                timer = undefined;
            }
            for (const state of states.values()) state.live?.abort.abort();
        },
        list(): MaintenanceTaskRow[] {
            return [...states.values()].map(rowOf);
        },
        run(id: string, trigger: MaintenanceTrigger): MaintenanceTaskRow {
            const state = stateOf(id);
            startRun(state, trigger);
            return rowOf(state);
        },
        stopTask(id: string): MaintenanceTaskRow {
            const state = stateOf(id);
            state.live?.abort.abort();
            return rowOf(state);
        },
        async setConfig(id: string, patch: MaintenanceTaskConfig): Promise<MaintenanceTaskRow> {
            const state = stateOf(id);
            const at = now();
            // 先校验再改状态：非法的任何一项都不往参数 / 开关 / 周期上落一半
            if (patch.intervalHours !== undefined) {
                if (!Number.isFinite(patch.intervalHours) || patch.intervalHours <= 0) {
                    throw new Error(`周期必须是正数（小时）：${String(patch.intervalHours)}`, {
                        cause: { code: 'maintenance/invalid-interval' },
                    });
                }
            }
            const paramPatch: Array<[string, number]> = [];
            if (patch.params !== undefined) {
                for (const [key, value] of Object.entries(patch.params)) {
                    const def = (state.def.params ?? []).find((p) => p.key === key);
                    if (def === undefined) {
                        throw new Error(`维护任务 ${id} 没有参数：${key}`, {
                            cause: { code: 'maintenance/unknown-param' },
                        });
                    }
                    if (typeof value !== 'number' || !Number.isFinite(value)) {
                        throw new Error(`${def.label}必须是数字：${String(value)}`, {
                            cause: { code: 'maintenance/invalid-param' },
                        });
                    }
                    const min = def.min ?? 0;
                    if (value < min) {
                        throw new Error(`${def.label}不能小于 ${String(min)}：${String(value)}`, {
                            cause: { code: 'maintenance/invalid-param' },
                        });
                    }
                    if (def.max !== undefined && value > def.max) {
                        throw new Error(`${def.label}不能大于 ${String(def.max)}：${String(value)}`, {
                            cause: { code: 'maintenance/invalid-param' },
                        });
                    }
                    paramPatch.push([key, value]);
                }
            }
            if (patch.enabled !== undefined) {
                const wasEnabled = state.enabled;
                state.enabled = patch.enabled;
                if (patch.enabled && !wasEnabled) {
                    state.nextRunAt = at + intervalMsOf(state.intervalHours);
                    state.deferredCount = 0;
                } else if (!patch.enabled) {
                    state.nextRunAt = null;
                }
            }
            if (patch.intervalHours !== undefined) {
                state.intervalHours = Math.round(patch.intervalHours * 100) / 100;
                if (state.enabled) state.nextRunAt = at + intervalMsOf(state.intervalHours);
            }
            for (const [key, value] of paramPatch) state.params[key] = value;
            persistConfig();
            armTimer();
            return rowOf(state);
        },
    };
}
