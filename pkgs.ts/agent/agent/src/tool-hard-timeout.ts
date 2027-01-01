// tool-hard-timeout.ts —— 工具执行的**统一硬超时**：所有工具套同一套「到点必返回」机制。
//
// 为什么要有（Work #330 u1，2027-01-01 复盘）：
//   · 2027-01-01 00:09 一条 bash 显式 `timeout: 600000` 跑了 **2,256,622ms（37.6 分钟）**才返回 ——
//     根因不是 runBash 的定时器没生效，而是**本机进了睡眠**（pmset：00:12:47 Idle Sleep →
//     00:47:31 DarkWake）：睡眠期间整个事件循环和所有 setTimeout 一起冻结，醒来瞬间才触发超时。
//     教训是「**任何工具都可能挂住（睡眠 / 子进程 / 外部 I/O）**」—— 只给 bash 一把超时不够。
//   · 其它工具（read / write / edit / run_code / job / MCP 工具 / work_* / …）各自要么有自己的
//     截止（bash / run_code / job wait）、要么**完全没有**（模型调了一个永不返回的 MCP 工具就
//     只能等 StallWatchdog 30 分钟的整轮 abort）。那一步的结局是「整轮被杀」，不是「这一条工具
//     超时返回、模型还能继续」。
//
// 本模块给每个工具套**同一把硬预算**：
//   · 到点（budget）就 resolve 成一次**工具级失败**（`ToolHardTimeoutError`）—— 模型看得见，
//     这一步的其余工具结果与后续步骤照常走（不像整轮 abort 那样把这一轮全带走）；
//   · 同时 abort 传给 `execute` 的 `AbortSignal` —— 有自己清理路径的工具（bash 的
//     `onAbort` → 杀整进程组、run_code 的 race）因此**照样把子进程/管道收掉**；
//   · 超时预算必须**显式传**（配置面 `--tool-timeout-ms`，缺省由内核常量兜底）——
//     不传就不装（测试 / 无预算宿主），不偷偷给一个默认。
//
// 调度顺序（有意，别改）：**先把工具跑起来，再挂硬超时定时器**。
//   Node 的定时器同一到期时刻时按**注册顺序**触发 —— 工具自己的超时（bash 的 `timeout` 参数
//   正好等于硬预算时）先注册、先触发、先 settle，于是**工具自己的超时语义（返回已收到的输出 +
//   timed_out: true，当数据）赢**；硬超时只在「工具自己没设 / 设得比硬预算还长」时兜底。
//
// 依赖倒置：本文件只认 AI SDK 的 `ToolSet` 形状（`execute(input, opts)`），不认识任何具体工具名；
// 豁免哪些名字（`ask` 这种本来就该无界等用户的）由调用方给。

import type { ToolSet } from 'ai';

/**
 * 所有工具的统一硬超时兜底（毫秒）：10 分钟。
 *
 * 取值理由：bash 自己的缺省是 300s（5 分钟）、`job wait` 上限也是 10 分钟 —— 10 分钟是
 * 「单个前台工具」的合理天花板，再长就该用 `bash background` 转后台作业（结束叫醒）而不是
 * 占着一轮。**必须能被 `--tool-timeout-ms` 覆盖**（default-params 规范：超时上限要有配置面）。
 */
// default-params-ok: 超时上限（内核兜底；配置面 --tool-timeout-ms 显式注入，启动行可观察）
export const DEFAULT_TOOL_HARD_TIMEOUT_MS = 600_000;

export interface ToolHardTimeoutInfo {
    readonly tool: string;
    readonly toolCallId?: string;
    readonly ms: number;
}

/** 工具到点被硬超时中止（code 进结构化字段，界面 / 日志另按它分支；别靠解析 message） */
export class ToolHardTimeoutError extends Error {
    readonly code = 'agent/tool-hard-timeout';
    readonly tool: string;
    readonly ms: number;
    constructor(info: ToolHardTimeoutInfo) {
        super(
            `[工具硬超时] ${info.tool} 执行超过 ${String(info.ms)}ms 未返回，已中止（到点必返回；` +
                `长任务请转后台作业再取结果）`,
            { cause: { code: 'agent/tool-hard-timeout', tool: info.tool, ms: info.ms } },
        );
        this.name = 'ToolHardTimeoutError';
        this.tool = info.tool;
        this.ms = info.ms;
    }
}

export interface WithToolHardTimeoutOptions {
    /** 硬预算（毫秒）；<= 0 / 非有限数 = 不装（调用方显式关掉） */
    readonly timeoutMs: number;
    /** 不受硬超时约束的工具名（例如 `ask`：等用户回答本来就没有截止） */
    readonly exempt?: Iterable<string>;
    /** 超时那一刻的观测回调（日志 / 遥测；不改变结果） */
    readonly onTimeout?: (info: ToolHardTimeoutInfo) => void;
}

interface ToolDefLike {
    execute?: (input: unknown, opts: unknown) => unknown;
}

/**
 * 给 ToolSet 里**每一个**工具装上同一个硬超时。
 *
 * - 没有 `execute` 的工具（纯声明 / 服务端执行的）原样保留；
 * - `exempt` 里的名字原样保留；
 * - 其它工具：`execute` 外面包一层 —— 传给它的 `opts.abortSignal` 换成一个 **linked AbortSignal**
 *   （外层 abort 照样向下传；硬超时时我们自己 abort 它），`opts` 其余字段原样透传；
 * - 工具同步抛错 → 原样抛（不算超时）；
 * - 超时 → reject `ToolHardTimeoutError`（AI SDK 会把它变成 `tool-error` 结果回给模型）。
 */
export function withToolHardTimeout(tools: ToolSet, options: WithToolHardTimeoutOptions): ToolSet {
    const timeoutMs = Number.isFinite(options.timeoutMs) ? Math.max(0, Math.floor(options.timeoutMs)) : 0;
    if (timeoutMs <= 0) return tools;
    const exempt = new Set(options.exempt ?? []);
    const out: ToolSet = {};
    for (const [name, def] of Object.entries(tools)) {
        const execute = (def as ToolDefLike).execute;
        if (typeof execute !== 'function' || exempt.has(name)) {
            out[name] = def;
            continue;
        }
        out[name] = {
            ...(def as unknown as Record<string, unknown>),
            execute: (input: unknown, opts: unknown) =>
                runOneWithHardTimeout(name, execute, input, opts, timeoutMs, options.onTimeout),
        } as ToolSet[string];
    }
    return out;
}

function runOneWithHardTimeout(
    tool: string,
    execute: (input: unknown, opts: unknown) => unknown,
    input: unknown,
    opts: unknown,
    timeoutMs: number,
    onTimeout: ((info: ToolHardTimeoutInfo) => void) | undefined,
): Promise<unknown> {
    const optsRecord = (typeof opts === 'object' && opts !== null ? opts : {}) as {
        toolCallId?: unknown;
        abortSignal?: unknown;
    };
    const toolCallId = typeof optsRecord.toolCallId === 'string' ? optsRecord.toolCallId : undefined;
    const outerSignal = optsRecord.abortSignal instanceof AbortSignal ? optsRecord.abortSignal : undefined;

    /** 传给工具内部的 signal：外层取消向下传；硬超时自己也 abort（让工具收子进程 / 管道） */
    const controller = new AbortController();
    const forwardOuterAbort = (): void => controller.abort(outerSignal?.reason);
    let listening = false;
    if (outerSignal !== undefined) {
        if (outerSignal.aborted) controller.abort(outerSignal.reason);
        else {
            outerSignal.addEventListener('abort', forwardOuterAbort, { once: true });
            listening = true;
        }
    }
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = (): void => {
        if (timer !== undefined) {
            clearTimeout(timer);
            timer = undefined;
        }
        if (listening && outerSignal !== undefined) outerSignal.removeEventListener('abort', forwardOuterAbort);
        listening = false;
    };

    return new Promise<unknown>((resolve, reject) => {
        let pending: Promise<unknown>;
        try {
            pending = Promise.resolve(execute(input, { ...optsRecord, abortSignal: controller.signal }));
        } catch (error) {
            cleanup();
            reject(error);
            return;
        }
        // 工具自己的定时器已经注册完 ⇒ 现在才挂我们的硬超时（同到期时刻时工具自己的先触发）
        timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            cleanup();
            const info: ToolHardTimeoutInfo = {
                tool,
                ...(toolCallId === undefined ? {} : { toolCallId }),
                ms: timeoutMs,
            };
            const error = new ToolHardTimeoutError(info);
            // 先 abort 再 reject：有清理路径的工具（bash 杀进程组）会在同一 tick 内开始收尾
            controller.abort(error);
            try {
                onTimeout?.(info);
            } catch {
                /* 观测回调炸了不能改变工具结局 */
            }
            reject(error);
        }, timeoutMs);
        pending.then(
            (value) => {
                if (settled) return;
                settled = true;
                cleanup();
                resolve(value);
            },
            (error: unknown) => {
                if (settled) return;
                settled = true;
                cleanup();
                reject(error);
            },
        );
    });
}
