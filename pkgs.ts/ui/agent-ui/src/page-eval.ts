// page-eval.ts —— 页面内 JS 执行（opt-in 的 `page.eval` 命令；Playwright evaluate 形状）。
//
// 只有页面自报 `eval` 能力（页面助手标题栏「脚本」开关 / 头像辅助图标开）才会发这条命令；到达后：
//   1. 先经 `askConfirm` 在页面弹确认（非阻塞，用户取消 → `denied: true`）；
//   2. 以 **主世界 async 函数体** 执行代码（`new AsyncFunction('console', body)`）：DOM / fetch / 真实状态都能碰，
//      所以它**不是安全沙箱** —— 确认弹窗就是闸门；
//   3. 结果 JSON 序列化后按字符预算截断（超限只回 `preview + truncated + chars`）；
//      console 输出收进 `logs`（也按预算截断）；超时由计时器判（同步死循环无法被中断，这一点要在说明书里说清）。
//
// 为什么单独一个文件：执行器纯函数（不依赖 driver.js / 页面桥 React），单测能在 node 环境直接跑。

export interface PageEvalConfirmRequest {
    /** 确认项名称（给页面确认弹窗区分是脚本执行） */
    name: string;
    prompt: string;
    input?: unknown;
}

export interface PageEvalOptions {
    /** 最多等多久（毫秒；含确认 + 执行；缺省 15s，上限 60s） */
    timeoutMs: number;
    /** 回传 JSON 的最大字符数（超出 → truncated + preview） */
    maxResultChars: number;
    /** 页面内确认弹窗（取消 → denied） */
    askConfirm: (request: PageEvalConfirmRequest) => boolean | Promise<boolean>;
}

/** 页面侧 `page.eval` 回包（与 runtime 的 PageEvalResult 同形状；两边字段要一起改） */
export interface PageEvalOutcome {
    ok: boolean;
    value?: unknown;
    truncated?: boolean;
    preview?: string;
    chars?: number;
    error?: string;
    timedOut?: boolean;
    denied?: boolean;
    durationMs?: number;
    logs?: string[];
}

const MAX_LOGS_CHARS = 2000;
const MAX_LOG_LINE_CHARS = 400;
const CONFIRM_CODE_PREVIEW_CHARS = 4000;
const MAX_TIMEOUT_MS = 60_000;

function describeArg(value: unknown): string {
    if (typeof value === 'string') return value;
    if (typeof value === 'number' || typeof value === 'boolean' || value === null || value === undefined) {
        return String(value);
    }
    try {
        const text = JSON.stringify(value);
        return typeof text === 'string' ? text : String(value);
    } catch {
        return String(value);
    }
}

function errorText(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/**
 * 执行一条 `page.eval` 命令（页面侧）：
 * **先确认** → 计时剩余预算 → 主世界 async 执行 → JSON 序列化 + 结果预算。
 */
export async function evaluatePageInBrowser(code: string, opts: PageEvalOptions): Promise<PageEvalOutcome> {
    const startedAt = Date.now();
    const timeoutMs = Math.min(Math.max(Math.floor(opts.timeoutMs), 1000), MAX_TIMEOUT_MS);
    const maxResultChars = Math.max(Math.floor(opts.maxResultChars), 256);

    if (typeof code !== 'string' || code.trim() === '') {
        return { ok: false, error: 'page.eval 缺 code', durationMs: Date.now() - startedAt };
    }

    const previewCode =
        code.length > CONFIRM_CODE_PREVIEW_CHARS
            ? `${code.slice(0, CONFIRM_CODE_PREVIEW_CHARS)}\n…（共 ${String(code.length)} 字）`
            : code;
    let confirmed: boolean;
    try {
        confirmed = await opts.askConfirm({
            name: 'page.eval',
            prompt:
                `页面助手要在当前页面执行一段脚本（${String(code.length)} 字，最多 ` +
                `${String(Math.ceil(timeoutMs / 1000))} 秒）。脚本以当前页面身份运行，能读写页面与真实数据 —— 确认执行吗？`,
            input: { code: previewCode },
        });
    } catch (error) {
        return {
            ok: false,
            error: `页面确认失败：${errorText(error)}`,
            durationMs: Date.now() - startedAt,
        };
    }
    if (!confirmed) {
        return {
            ok: false,
            denied: true,
            error: '用户取消了确认，未执行',
            durationMs: Date.now() - startedAt,
        };
    }

    const remaining = timeoutMs - (Date.now() - startedAt);
    if (remaining <= 0) {
        return {
            ok: false,
            timedOut: true,
            error: `执行超时（${String(timeoutMs)}ms 已花在确认上）`,
            durationMs: Date.now() - startedAt,
        };
    }

    // console 捕获（截断）：代码里直接写 console.log 时走这个替身（作为函数参数传入，遮蔽全局 console）
    const logs: string[] = [];
    let logChars = 0;
    const collect = (level: string, args: unknown[]): void => {
        if (logChars >= MAX_LOGS_CHARS) return;
        let line = `[${level}] ${args.map(describeArg).join(' ')}`;
        if (line.length > MAX_LOG_LINE_CHARS) line = `${line.slice(0, MAX_LOG_LINE_CHARS)}…`;
        logs.push(line);
        logChars += line.length;
    };
    const pageConsole = {
        log: (...args: unknown[]) => collect('log', args),
        info: (...args: unknown[]) => collect('info', args),
        warn: (...args: unknown[]) => collect('warn', args),
        error: (...args: unknown[]) => collect('error', args),
        debug: (...args: unknown[]) => collect('log', args),
    };
    const withLogs = (out: PageEvalOutcome): PageEvalOutcome => (logs.length === 0 ? out : { ...out, logs });

    const TIMEOUT = Symbol('page-eval-timeout');
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        const AsyncFunction = Object.getPrototypeOf(async function noop() {
            /* 只为取 constructor（AsyncFunction） */
        }).constructor as new (...args: string[]) => (...args: unknown[]) => Promise<unknown>;
        const runner = new AsyncFunction('console', `return await (async () => {\n${code}\n})();`);
        const timerPromise = new Promise<typeof TIMEOUT>((resolve) => {
            timer = setTimeout(() => {
                resolve(TIMEOUT);
            }, remaining);
        });
        const value = await Promise.race([runner(pageConsole), timerPromise]);
        const durationMs = Date.now() - startedAt;
        if (value === TIMEOUT) {
            return withLogs({
                ok: false,
                timedOut: true,
                error: `执行超时（${String(timeoutMs)}ms；同步死循环无法被中断，超时只对 await / 异步有效）`,
                durationMs,
            });
        }
        if (value === undefined) {
            return withLogs({ ok: true, value: null, durationMs });
        }
        let text: string | undefined;
        try {
            text = JSON.stringify(value);
        } catch (error) {
            return withLogs({
                ok: false,
                error: `返回值不能 JSON 序列化：${errorText(error)}`,
                durationMs,
            });
        }
        if (typeof text !== 'string') {
            return withLogs({
                ok: false,
                error: '返回值不可 JSON 序列化（函数 / symbol / BigInt 等）',
                durationMs,
            });
        }
        if (text.length > maxResultChars) {
            return withLogs({
                ok: true,
                truncated: true,
                preview: text.slice(0, maxResultChars),
                chars: text.length,
                durationMs,
            });
        }
        return withLogs({ ok: true, value: JSON.parse(text) as unknown, durationMs });
    } catch (error) {
        return withLogs({ ok: false, error: errorText(error), durationMs: Date.now() - startedAt });
    } finally {
        if (timer !== undefined) clearTimeout(timer);
    }
}
