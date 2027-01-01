// tool-hard-timeout.test.ts —— 工具统一硬超时（Work #330 u1）。
//
// 钉的是「到点必返回」这条契约：
//   · 挂住的工具到点一定 settle 成 `ToolHardTimeoutError`（不是永远挂住，也不是整轮被杀）；
//   · 超时同时 abort 传给工具的 signal（bash 据此杀整进程组）；
//   · 外层 abort 照样向下传；
//   · 豁免名单（ask）不受约束；
//   · 工具自己先返回 → 定时器清掉，之后不再触发 onTimeout。

import { describe, expect, it } from 'vitest';

import { ToolHardTimeoutError, withToolHardTimeout, type ToolHardTimeoutInfo } from '@diy-agent/agent';

type Exec = (input: unknown, opts: { toolCallId?: string; abortSignal?: AbortSignal }) => Promise<unknown>;

function toolsOf(defs: Record<string, Exec>): Record<string, { execute: Exec }> {
    return Object.fromEntries(Object.entries(defs).map(([name, execute]) => [name, { execute }]));
}

async function call(
    tools: Record<string, { execute: Exec }>,
    name: string,
    opts: { toolCallId?: string; abortSignal?: AbortSignal } = {},
): Promise<unknown> {
    return await tools[name]!.execute({ q: 1 }, opts);
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe('withToolHardTimeout（所有工具统一硬超时）', () => {
    it('① 挂住的工具到点必返回：ToolHardTimeoutError + code + onTimeout 回调', async () => {
        const times: ToolHardTimeoutInfo[] = [];
        const tools = withToolHardTimeout(toolsOf({ never: () => new Promise(() => {}) }), {
            timeoutMs: 40,
            onTimeout: (info) => times.push(info),
        }) as never as Record<string, { execute: Exec }>;

        const started = Date.now();
        const error = await call(tools, 'never', { toolCallId: 'call-1' }).then(
            () => undefined,
            (e: unknown) => e,
        );
        const elapsed = Date.now() - started;

        expect(error).toBeInstanceOf(ToolHardTimeoutError);
        expect((error as ToolHardTimeoutError).code).toBe('agent/tool-hard-timeout');
        expect((error as ToolHardTimeoutError).tool).toBe('never');
        expect((error as ToolHardTimeoutError).ms).toBe(40);
        expect(elapsed).toBeLessThan(1_000);
        expect(times).toEqual([{ tool: 'never', toolCallId: 'call-1', ms: 40 }]);
    });

    it('② 超时同时 abort 传给工具的 signal（bash 靠它杀整进程组）', async () => {
        let aborted = false;
        const tools = withToolHardTimeout(
            toolsOf({
                bash: (_input, opts) =>
                    new Promise((_resolve, reject) => {
                        opts.abortSignal?.addEventListener('abort', () => {
                            aborted = true;
                            reject(new Error('inner-aborted'));
                        });
                    }),
            }),
            { timeoutMs: 30 },
        ) as never as Record<string, { execute: Exec }>;

        const error = await call(tools, 'bash').then(
            () => undefined,
            (e: unknown) => e,
        );
        expect(aborted).toBe(true);
        // 结局以硬超时为准（不是内部 abort 的那个错）
        expect(error).toBeInstanceOf(ToolHardTimeoutError);
    });

    it('③ 外层 abort 照样向下传（超时不是唯一的中止来源）', async () => {
        let aborted = false;
        const tools = withToolHardTimeout(
            toolsOf({
                read: (_input, opts) =>
                    new Promise((_resolve, reject) => {
                        opts.abortSignal?.addEventListener('abort', () => {
                            aborted = true;
                            reject(new Error('outer-aborted'));
                        });
                    }),
            }),
            { timeoutMs: 10_000 },
        ) as never as Record<string, { execute: Exec }>;

        const outer = new AbortController();
        const promise = call(tools, 'read', { abortSignal: outer.signal }).then(
            () => undefined,
            (e: unknown) => e,
        );
        await sleep(20);
        outer.abort();
        const error = await promise;

        expect(aborted).toBe(true);
        expect(error).not.toBeInstanceOf(ToolHardTimeoutError);
        expect((error as Error).message).toBe('outer-aborted');
    });

    it('④ 豁免名单里的工具不受硬超时约束（ask 等用户回答本来无界）', async () => {
        let settled = false;
        const tools = withToolHardTimeout(
            toolsOf({
                ask: () =>
                    new Promise(() => {
                        /* 一直等 */
                    }),
            }),
            { timeoutMs: 30, exempt: ['ask'] },
        ) as never as Record<string, { execute: Exec }>;

        const pending = call(tools, 'ask').then(
            () => {
                settled = true;
            },
            () => {
                settled = true;
            },
        );
        await sleep(80);
        expect(settled).toBe(false);
        void pending;
    });

    it('⑤ 工具自己先返回：正常透传值，定时器清掉（不再触发 onTimeout）', async () => {
        const times: ToolHardTimeoutInfo[] = [];
        const tools = withToolHardTimeout(toolsOf({ fast: async () => 'done' }), {
            timeoutMs: 40,
            onTimeout: (info) => times.push(info),
        }) as never as Record<string, { execute: Exec }>;

        await expect(call(tools, 'fast')).resolves.toBe('done');
        await sleep(80);
        expect(times).toEqual([]);
    });

    it('⑥ 工具同步抛错原样抛（不算超时）', async () => {
        const tools = withToolHardTimeout(
            toolsOf({
                bad: () => {
                    throw new Error('boom');
                },
            }),
            { timeoutMs: 40 },
        ) as never as Record<string, { execute: Exec }>;

        await expect(call(tools, 'bad')).rejects.toThrow('boom');
    });

    it('⑦ timeoutMs <= 0 不装：原样返回同一个 ToolSet', () => {
        const original = toolsOf({ fast: async () => 'ok' });
        expect(withToolHardTimeout(original as never, { timeoutMs: 0 })).toBe(original);
    });
});
