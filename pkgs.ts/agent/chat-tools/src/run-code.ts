// tools/run-code.ts —— `run_code`：让 bot 用一段代码代替「bash 拼 CLI + 解析文本」。
//
// 为什么要有它：同一个动作（列 bot / 改任务 / 查状态）用 CLI 要「拼命令 + 读输出 + 猜格式」，
// 用代码就是 `await api.bots.update({...})` —— 强类型、参数错立刻报、返回值是结构化对象。
// 这也是 diy 的独有优势：服务端 handler 就在本进程里，不必绕 shell 子进程。
//
// 分工：引擎（`@diy-agent/code-runtime`）只管**怎么跑**；这里只管**给模型什么接口**。

import { tool } from 'ai';
import { z } from 'zod';

import { formatApiHelp, makeGlobals } from '@diy-agent/code-runtime';

import type { RunCodeHost } from '@diy-agent/agent-tools-contracts';

/**
 * 一条代码的缺省预算：比 bash 短得多 —— 代码里不该出现「跑十分钟」的活（那该转后台作业）。
 *
 * 为什么给 30s 而不是 10s：`chat.wait` 是个合法用法（写 `await api.chat.wait({timeoutMs})` 守一件事），
 * 预算比它小的话「一用就撞超时」；差距留得够开，模型中招的概率才低。
 */
export const DEFAULT_RUN_CODE_TIMEOUT_MS = 30_000;

/** `run_code` 的完整说明书 —— 模型只看得到这段文字，写清"能用什么 / 不能用什么" */
function describe(host: RunCodeHost): string {
    const hasApi = host.api !== undefined;
    const lines = [
        '**何时用**：要调后台 API（`api.*`）、数 / 筛数据、一次改多条时用。',
        '执行一段 **JS 代码体**（不是表达式）：可以直接写 await / return，不用自己套 IIFE。',
        '**每次调用先写 `description`**（一句话说清这段代码在干什么，如「数各包里的 TODO」）—— 它是必填，漏了这条调用会被入参校验直接拒掉（代码不跑、这一步白跑）。',
        '比 bash+CLI 更可靠：参数错会立刻报错，返回值是结构化对象，不用解析文本。',
        '',
        '可用：',
        ...(hasApi
            ? [
                  '· api.… —— 后台 RPC（强类型）。调用形式：`await api.chat.list({})`；',
                  '  参数别猜：`apiHelp()` 列全部方法 + 签名，`apiHelp("chat")` 只看一个域，',
                  '  `apiHelp("chat.wait")` 看单个方法的参数说明与返回形状。',
              ]
            : ['· （这个会话没有挂 RPC，只能用纯 JS）']),
        '· console.log/info/warn/error —— 输出随结果返回（总量超 64KB 截断）',
        '· sleep(ms) / now() / clone(v) / fetch',
        '· JSON / Math / Date / URL / TextEncoder / TextDecoder',
        '',
        '没有：process / require / import —— 读写文件用 `read` / `write` / `edit`，跑命令用 `bash`（本工具只跑代码体）。',
        '代码里**没有 `vars` / 上下文变量**（系统消息里的 `vars.*` 不是 JS 变量；要什么值就从消息正文抄进代码，或调 api 查）。',
        '失败（抛异常 / 超时）会把错误正文 + console 日志作为失败结果返回（与 bash 一样标错）。',
        '**分工**：要数东西 / 筛数据 / 一次改多条 → 用它（比 bash 拼 CLI 再解析文本可靠）；只是看一眼文件 / 改几行 → `read` / `edit`。',
        '返回值必须可序列化：函数、循环引用会得到 `[unserializable: …]` 占位串。',
        `超时缺省 ${String(host.timeoutMs ?? DEFAULT_RUN_CODE_TIMEOUT_MS)}ms（可用 timeoutMs 调）。`,
        '同步死循环会被杀掉；`await` 之后卡住的长任务只能等超时 —— 长时间活请用 bash 的 background。',
    ];
    return lines.join('\n');
}

export function runCodeTool(host: RunCodeHost) {
    return tool({
        description: describe(host),
        inputSchema: z.object({
            // 与 bash 同一个参数（2026-12-12 用户「bash/code 都挂一个」；dsh 的 run_code 也这样）
            description: z
                .string()
                .min(1)
                .describe(
                    // 与 bash / pwsh 同一句写法（短 + required 打头 + 三个例子）
                    '**必填**：一句话说清这段代码在干什么（主动语态，5~10 个词，会当作卡片标题）。' +
                        '漏了这条调用会被直接拒掉（代码不跑）。' +
                        '例：「数各包里的 TODO」「读失败的测试和 fixture」「把配置键改名」。',
                ),
            code: z.string().min(1).describe('JS 代码体（可含 await / return）'),
            timeoutMs: z.number().int().min(0).optional().describe('本次超时（毫秒；0 = 不设，排障用）'),
        }),
        execute: async ({ code, timeoutMs }) => {
            const budget = timeoutMs ?? host.timeoutMs ?? DEFAULT_RUN_CODE_TIMEOUT_MS;
            const result = await host.runtime.run(code, {
                timeoutMs: budget,
                ...(host.signal === undefined ? {} : { signal: host.signal }),
                globals: makeGlobals({
                    api: host.api,
                    ...(host.apiHelp === undefined ? {} : { apiHelp: host.apiHelp }),
                    ...(host.signal === undefined ? {} : { signal: host.signal }),
                }),
            });
            /*
             * 失败要**抛**（与 bash 的 `if (run.failed) throw new Error(run.text)` 同一口径）：
             * 返回 `{outcome:'error'}` 对象会被当成一次**成功**的工具调用 —— 事件条 state=ok、
             * 时间线不标红、错误数不记，模型也只看到一段正常工具输出（2026-12-19 用户报：
             * lab 自查里 ReferenceError 那条「没有把对应的事件条标示错误」）。
             */
            if (result.outcome !== 'ok') {
                const head =
                    typeof result.value === 'string' && result.value !== ''
                        ? result.value
                        : result.outcome === 'timeout'
                          ? `[超时] 代码执行超过 ${String(budget)}ms 未返回（timeoutMs 可调；长任务用 bash background）`
                          : result.outcome === 'aborted'
                            ? '[已中止] 代码执行被中止'
                            : '[错误] 代码执行失败';
                const tail =
                    result.logs.length === 0
                        ? ''
                        : '\n' + result.logs.map((l) => `[${l.level}] ${l.text}`).join('\n');
                throw new Error(`${head}${tail}`);
            }
            return {
                outcome: result.outcome,
                value: result.value,
                logs: result.logs,
                truncated: result.truncated,
                durationMs: result.durationMs,
            };
        },
    });
}

export { formatApiHelp };
