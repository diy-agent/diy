// in-process.ts —— 引擎实现之一：在**当前进程**用 Node `vm` 跑模型代码。
//
// 选 `vm.Script#runInContext({ timeout })` 而不是 `eval` / `new Function` 的唯一理由：
// **只有它能杀掉同步死循环**（V8 interrupt）。`Promise.race` 对 `while(true){}` 无效 ——
// 同步代码占着主线程，race 的回调根本没机会跑。
//
// ⚠️ 已知边界（同进程的硬限制，换不了）：
//   1. `vm` 的 timeout **只覆盖 `runInContext` 的同步段**。代码进了 `await` 之后，
//      promise 恢复时已经在 microtask 里，vm 管不到 —— `await x(); while(true){}`
//      会永久卡住事件循环。要杀它只能换 worker / 子进程（`CodeRuntime` 就是为这个留的）。
//   2. 内存**无法限制**（`vm.createContext` 没有 memory limit）。只能靠输出预算 + 超时
//      间接兜住"吐爆内存"的最常见形态。
//   3. `vm` 不是安全边界（`this.constructor.constructor('return process')()` 能拿到 process）。
//      这一层按"自托管 app 不设防"的口径设计：它防误用，不防恶意。
//   4. 沙箱里 **fire-and-forget 的 promise rejection 不会回到 `run()` 的 promise**（它只在
//      realm 内部未处理）——必须由进程级 `unhandledRejection` 兜住，归因回那一次 run 并只记日志，
//      否则 Node 的缺省行为是把整个 diy2 服务端进程 exit 1（2026-12-24 真事故，任务 #219）。

import vm from 'node:vm';

import { type CodeRuntime, type LogEntry, type RunLimits, type RunOptions, type RunResult } from './types.js';

/** 代码体包装成 async 函数：模型可以直接写 `return` / `await`，不必自己套 IIFE */
const WRAP_PREFIX = '(async () => {\n';
const WRAP_SUFFIX = '\n})()';

/**
 * 沙箱禁掉动态 `import()` 的统一解释（模型看得懂：说清能用什么，而不是丢 Node 的内部错码）。
 *
 * 为什么不放开：`import()` 在 vm 里要么走主上下文 loader（把宿主的模块图递给模型代码），
 * 要么需要 `--experimental-vm-modules`；run_code 的契约本来就是「没有 import / require / process」。
 */
const IMPORT_UNSUPPORTED_MESSAGE =
    'run_code 沙箱不支持 import()：这里没有 import / require / process。读文件用 read / write / edit（或 bash），调后台接口用 api.*';

/** `vm` 超时抛的错码（Node 内部常量，没有公开导出） */
function isTimeoutError(error: unknown): boolean {
    return (
        error !== null &&
        typeof error === 'object' &&
        'code' in error &&
        (error as { code?: unknown }).code === 'ERR_SCRIPT_EXECUTION_TIMEOUT'
    );
}

/** 把任意值投影成可序列化的形状；不可序列化的给占位串（不给它漏活对象的机会） */
function projectValue(value: unknown, maxChars: number): unknown {
    if (value === undefined) return undefined;
    const type = typeof value;
    if (type === 'function') return '[unserializable: function]';
    if (type === 'symbol') return '[unserializable: symbol]';
    if (type === 'bigint') return `${String(value)}n`;
    let json: string | undefined;
    try {
        json = JSON.stringify(value);
    } catch {
        // 循环引用 / getter 抛错 / Proxy 陷阱 —— 都归到这里，不让它炸穿引擎
        return `[unserializable: ${type}]`;
    }
    if (json === undefined) return `[unserializable: ${type}]`;
    if (json.length <= maxChars) return JSON.parse(json) as unknown;
    return `${json.slice(0, maxChars)}…[值超 ${String(maxChars)} 字符已截断]`;
}

/**
 * vm 的 context 是**独立 realm**：`setTimeout` / `queueMicrotask` 不会自动存在。
 *
 * 这三个是引擎的基础设施（模型代码天天要 `await sleep(ms)`），所以由引擎注入，
 * 调用方的 `globals` 只放业务东西。定时器一律 `unref` 并记账：模型留一个超长
 * 定时器不该把进程挂住，run 结束时统一清掉。
 */
function createTimers(): { globals: Record<string, unknown>; dispose: () => void } {
    const pending = new Set<NodeJS.Timeout>();
    return {
        globals: {
            setTimeout: (fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]): NodeJS.Timeout => {
                const timer = setTimeout(fn, ms, ...args);
                timer.unref?.();
                pending.add(timer);
                return timer;
            },
            clearTimeout: (timer?: NodeJS.Timeout): void => {
                if (timer !== undefined) pending.delete(timer);
                clearTimeout(timer);
            },
            queueMicrotask,
        },
        dispose: () => {
            for (const timer of pending) clearTimeout(timer);
            pending.clear();
        },
    };
}

/** console 的限量收集器：超预算后**停止收集并留一条说明**（不静默丢） */
function createLogCollector(limits: RunLimits): {
    console: Record<LogEntry['level'], (...args: unknown[]) => void>;
    drain: () => LogEntry[];
    readonly truncated: boolean;
} {
    const logs: LogEntry[] = [];
    let bytes = 0;
    let truncated = false;
    const push = (level: LogEntry['level']) => {
        return (...args: unknown[]): void => {
            if (truncated) return;
            const text = args
                .map((arg) => {
                    if (typeof arg === 'string') return arg;
                    try {
                        return JSON.stringify(arg) ?? String(arg);
                    } catch {
                        return '[unserializable]';
                    }
                })
                .join(' ')
                .slice(0, limits.logChars);
            const size = Buffer.byteLength(text, 'utf8');
            if (bytes + size > limits.logBytes) {
                truncated = true;
                logs.push({ level: 'warn', text: `[输出超 ${String(limits.logBytes)} 字节预算，后续日志已丢弃]` });
                return;
            }
            bytes += size;
            logs.push({ level, text });
        };
    };
    return {
        console: {
            log: push('log'),
            info: push('info'),
            warn: push('warn'),
            error: push('error'),
            debug: push('debug'),
        },
        drain: () => logs,
        get truncated() {
            return truncated;
        },
    };
}

/**
 * 沙箱 run 的归因记录：用 realm 的 `Promise.prototype` 作键（每个 run 一个新 context → 一个新
 * realm，所以原型对象能把一个未捕获的 promise 唯一对应回它属于哪次 run）。
 */
interface SandboxRunRecord {
    report: (message: string) => void;
}

/** 未捕获 rejection 的通知（引擎只记日志，**不让进程退出**） */
export interface UnhandledRejectionInfo {
    /** 归因到的 run 序号（引擎实例内自增） */
    readonly runId: number;
    /** 可读的错误描述（动态 import 已被翻译成人话） */
    readonly message: string;
}

export interface InProcessVmOptions {
    /**
     * 沙箱里出现未捕获 rejection 时的通知口（缺省 `console.warn`）。
     *
     * 注意：通知的时候那次 run 往往已经结束（Node 在下个 tick 才发事件）—— 所以不能只是
     * “写进 RunResult”；还在跑的情况也会进那次 run 的 logs。
     */
    readonly onUnhandledRejection?: (info: UnhandledRejectionInfo) => void;
}

let nextRunId = 0;
let unhandledListenerInstalled = false;
const realmOwners = new WeakMap<object, SandboxRunRecord>();

/**
 * 装进程级 `unhandledRejection` 兜底（幂等，装一次跑到底）。
 *
 * 有监听器 = Node **不再**把未捕获 rejection 按缺省行为抛成 uncaughtException → exit 1 ——
 * 这正是这次要保的东西：模型写的一句 `import(...)` 或 `void fetch(...)` 不该把整个 diy2
 * 服务端拖死。归得到的记录到那一次 run 上，归不到的（宿主自己的 promise）也只记日志。
 */
function ensureUnhandledRejectionListener(): void {
    if (unhandledListenerInstalled) return;
    unhandledListenerInstalled = true;
    process.on('unhandledRejection', (reason: unknown, promise: Promise<unknown>) => {
        const message = describeError(reason);
        const proto = Object.getPrototypeOf(promise) as object | null;
        const owner = proto === null ? undefined : realmOwners.get(proto);
        if (owner !== undefined) {
            owner.report(message);
            return;
        }
        console.warn(`[code-runtime] 未捕获的 rejection（归不到具体 run，进程不退出）: ${message}`);
    });
}

/**
 * 进程内 `vm` 引擎。
 *
 * 快（无进程/线程启动成本）、能直传活对象（typed RPC client 的 Proxy 可以直接注入）；
 * 代价是**杀不掉 `await` 之后的死循环**、限不了内存 —— 见文件头的已知边界。
 */
export class InProcessVmRuntime implements CodeRuntime {
    readonly name = 'in-process-vm';

    constructor(
        private readonly limits: RunLimits,
        private readonly options: InProcessVmOptions = {},
    ) {}

    async run(code: string, opts: RunOptions): Promise<RunResult> {
        ensureUnhandledRejectionListener();
        const started = performance.now();
        const elapsed = (): number => Math.round(performance.now() - started);
        const collector = createLogCollector(this.limits);
        const timers = createTimers();
        let finished = false;
        /** 所有出口都过这里：清定时器 + 保证 `durationMs` 是收尾那一刻的值 */
        const finish = (result: Omit<RunResult, 'durationMs'>): RunResult => {
            finished = true;
            timers.dispose();
            return { ...result, durationMs: elapsed() };
        };
        const runId = ++nextRunId;
        const record: SandboxRunRecord = {
            report: (message) => {
                if (!finished) {
                    // 这一跑还没收尾：直接进它的 logs（模型 / 调用方都能看到）
                    collector.console.warn(`[未捕获的 rejection] ${message}`);
                    return;
                }
                this.reportLateRejection(runId, message);
            },
        };
        // 定时器由引擎注入；`console` 由引擎**覆盖**（调用方传的同名键不算数）
        const sandbox: Record<string, unknown> = { ...timers.globals, ...opts.globals, console: collector.console };
        const context = vm.createContext(sandbox);
        // 这个 context 的 realm 自己的 Promise.prototype —— 以后它产出的未捕获 promise 才能归因回来
        realmOwners.set(vm.runInContext('Promise.prototype', context) as object, record);
        const script = new vm.Script(WRAP_PREFIX + code + WRAP_SUFFIX, {
            filename: 'run_code.js',
            // 显式给回调（本应被叫到时直接拒掉）；没开 --experimental-vm-modules 时 Node 会给
            // ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING_FLAG —— 两种都由 describeError 翻译成人话
            importModuleDynamically: () => Promise.reject(new Error(IMPORT_UNSUPPORTED_MESSAGE)),
        });

        if (opts.signal?.aborted === true) {
            return finish({ value: undefined, logs: [], truncated: false, outcome: 'aborted' });
        }

        // ── 同步段：vm 的 timeout 在这里有效（能杀 while(true)）──
        let promise: Promise<unknown>;
        try {
            // 0 = 不设超时（调度方显式要求）；vm 只吃正数，传 0 会被当成"立刻超时"
            promise = (
                opts.timeoutMs > 0
                    ? script.runInContext(context, { timeout: opts.timeoutMs })
                    : script.runInContext(context)
            ) as Promise<unknown>;
        } catch (error) {
            const timedOut = isTimeoutError(error);
            return finish({
                value: timedOut ? undefined : `[引擎错误] ${describeError(error)}`,
                logs: collector.drain(),
                truncated: collector.truncated,
                outcome: timedOut ? 'timeout' : 'error',
            });
        }

        // ── 异步段：race 只能放弃等待，**杀不掉**还在跑的代码（见文件头边界 1）──
        const outcome = await raceWithTimeout(promise, opts.timeoutMs, opts.signal);
        if (outcome.kind === 'timeout') {
            return finish({
                value: undefined,
                logs: collector.drain(),
                truncated: collector.truncated,
                outcome: 'timeout',
            });
        }
        if (outcome.kind === 'aborted') {
            return finish({
                value: undefined,
                logs: collector.drain(),
                truncated: collector.truncated,
                outcome: 'aborted',
            });
        }
        if (outcome.kind === 'error') {
            return finish({
                value: `[引擎错误] ${describeError(outcome.error)}`,
                logs: collector.drain(),
                truncated: collector.truncated,
                outcome: 'error',
            });
        }
        return finish({
            value: projectValue(outcome.value, this.limits.valueChars),
            logs: collector.drain(),
            truncated: collector.truncated,
            outcome: 'ok',
        });
    }

    /** run 已经收尾后才到的未捕获 rejection：照样归因到那次 run 并记日志（宿主进程不退出） */
    private reportLateRejection(runId: number, message: string): void {
        const info: UnhandledRejectionInfo = { runId, message };
        if (this.options.onUnhandledRejection !== undefined) {
            try {
                this.options.onUnhandledRejection(info);
                return;
            } catch (callbackError) {
                // 监听回调自己炸了也不能把进程带走
                console.warn(`[code-runtime] onUnhandledRejection 回调抛错: ${describeError(callbackError)}`);
            }
        }
        console.warn(
            `[code-runtime] 沙箱 run #${String(runId)} 的未捕获 rejection（已忽略，进程不退出）: ${message}`,
        );
    }
}

type RaceOutcome =
    | { kind: 'ok'; value: unknown }
    | { kind: 'timeout' }
    | { kind: 'aborted' }
    | { kind: 'error'; error: unknown };

function raceWithTimeout(
    promise: Promise<unknown>,
    timeoutMs: number,
    signal: AbortSignal | undefined,
): Promise<RaceOutcome> {
    return new Promise<RaceOutcome>((resolve) => {
        let settled = false;
        const done = (result: RaceOutcome): void => {
            if (settled) return;
            settled = true;
            if (timer !== undefined) clearTimeout(timer);
            signal?.removeEventListener('abort', onAbort);
            resolve(result);
        };
        const onAbort = (): void => done({ kind: 'aborted' });
        const timer = timeoutMs > 0 ? setTimeout(() => done({ kind: 'timeout' }), timeoutMs) : undefined;
        if (timer !== undefined) timer.unref?.();
        signal?.addEventListener('abort', onAbort, { once: true });
        promise.then(
            (value) => done({ kind: 'ok', value }),
            (error: unknown) => done({ kind: 'error', error }),
        );
    });
}

/**
 * Node 对 vm 里动态 `import()` 丢的原始错码：
 *   · ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING —— 压根没给 `importModuleDynamically`
 *   · ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING_FLAG —— 给了回调但本进程没开 `--experimental-vm-modules`
 *     （Node 24 默认没开，回调不会被叫到，直接拿这个错）
 * 两者对模型都是"裸错"，统一翻译成 `IMPORT_UNSUPPORTED_MESSAGE`。
 */
function isDynamicImportError(error: unknown): boolean {
    if (error === null || typeof error !== 'object' || !('code' in error)) return false;
    const code = (error as { code?: unknown }).code;
    return code === 'ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING' || code === 'ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING_FLAG';
}

function describeError(error: unknown): string {
    if (isDynamicImportError(error)) return IMPORT_UNSUPPORTED_MESSAGE;
    if (error instanceof Error) return `${error.name}: ${error.message}`;
    return String(error);
}
