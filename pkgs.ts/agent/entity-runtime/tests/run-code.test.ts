import { describe, expect, it } from 'vitest';

import { DEFAULT_LIMITS, InProcessVmRuntime } from '@diy-agent/code-runtime';

import { runCodeTool, DEFAULT_RUN_CODE_TIMEOUT_MS } from '../../chat-tools/src/run-code';

const runtime = new InProcessVmRuntime(DEFAULT_LIMITS);

/** 调工具（绕过 ai SDK 的 tool-call 编排，直接跑 execute） */
async function callTool(
    tool: ReturnType<typeof runCodeTool>,
    input: { code: string; timeoutMs?: number },
): Promise<Record<string, unknown>> {
    const run = tool.execute as unknown as (i: unknown, o: unknown) => Promise<Record<string, unknown>>;
    return run(input, { toolCallId: 't1', messages: [] });
}

describe('run_code 工具', () => {
    it('模型代码里能 await api 调用并拿回结构化结果', async () => {
        const tool = runCodeTool({
            runtime,
            api: { bots: { list: async (): Promise<Array<{ id: string }>> => [{ id: 'b1' }, { id: 'b2' }] } },
            apiHelp: [{ path: 'diy2.bots.list', desc: '列 bot', mode: 'unary' }],
        });
        const out = await callTool(tool, {
            code: 'const bots = await api.bots.list({}); return bots.map((b) => b.id);',
        });
        expect(out['outcome']).toBe('ok');
        expect(out['value']).toEqual(['b1', 'b2']);
    });

    it('apiHelp() 能列出可调方法（api 是 Proxy，没有这份就检索不了）', async () => {
        const tool = runCodeTool({
            runtime,
            api: {},
            apiHelp: [{ path: 'diy2.chats.create', desc: '建房间', mode: 'unary' }],
        });
        const out = await callTool(tool, { code: 'return apiHelp();' });
        expect(out['value']).toContain('chats.create({})');
    });

    it('console 输出随结果返回', async () => {
        const tool = runCodeTool({ runtime, api: {} });
        const out = await callTool(tool, { code: 'console.log("hi"); return 1;' });
        expect(out['logs']).toEqual([{ level: 'log', text: 'hi' }]);
    });

    it('超时抛错（与 bash 同一口径：失败不能长得像成功）', async () => {
        const tool = runCodeTool({ runtime, api: {} });
        await expect(callTool(tool, { code: 'while (true) {}', timeoutMs: 30 })).rejects.toThrow(/超时/);
    });

    it('代码报错（ReferenceError 这类）抛错，带「[引擎错误]」正文 + console 日志', async () => {
        const tool = runCodeTool({ runtime, api: {} });
        await expect(
            callTool(tool, { code: 'console.log("before"); throw new Error("boom");' }),
        ).rejects.toThrow(/\[引擎错误\].*boom[\s\S]*\[log\] before/s);
    });

    it('未捕获的 ReferenceError（如 vars.chat）也走失败（state=error 那条路）', async () => {
        const tool = runCodeTool({ runtime, api: {} });
        await expect(callTool(tool, { code: 'const id = vars.chat.chatId; return id;' })).rejects.toThrow(
            /ReferenceError/,
        );
    });

    it('没有 api 时说明书写明"没有挂 RPC"', async () => {
        const withoutApi = runCodeTool({ runtime });
        const withApi = runCodeTool({ runtime, api: {} });
        expect(withoutApi.description).toContain('没有挂 RPC');
        expect(withApi.description).toContain('apiHelp()');
    });

    it('说明书明说「先写 description」且它是必填（漏了就整步被拒，2026-12-12）', async () => {
        const tool = runCodeTool({ runtime, api: {} });
        expect(tool.description).toContain('先写 `description`');
        const schema = tool.inputSchema as unknown as { safeParse: (v: unknown) => { success: boolean } };
        expect(schema.safeParse({ code: 'return 1;' }).success).toBe(false);
        expect(schema.safeParse({ description: '算个数', code: 'return 1;' }).success).toBe(true);
    });

    it('缺省预算不是 0（= 不设超时那个坑）', async () => {
        expect(DEFAULT_RUN_CODE_TIMEOUT_MS).toBeGreaterThan(0);
        expect(DEFAULT_RUN_CODE_TIMEOUT_MS).toBeLessThanOrEqual(60_000);
    });
});
