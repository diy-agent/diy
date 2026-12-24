// page-eval.test.ts —— 页面内 JS 执行器（opt-in 的 page.eval）：确认闸门 / 结果预算 / 日志 / 超时 / 错误。

import { describe, expect, it } from 'vitest';

import { evaluatePageInBrowser } from '../src/page-eval';

const allow = async (): Promise<boolean> => true;
const deny = async (): Promise<boolean> => false;

describe('evaluatePageInBrowser（page.eval）', () => {
    it('先走确认（带 code 预览），确认后执行 async 函数体并回 JSON 值 + durationMs', async () => {
        let seen: { name: string; prompt: string; input?: unknown } | undefined;
        const out = await evaluatePageInBrowser('const a = await Promise.resolve(1); return a + 1;', {
            timeoutMs: 2000,
            maxResultChars: 16_000,
            askConfirm: async (request) => {
                seen = request;
                return true;
            },
        });
        expect(seen?.name).toBe('page.eval');
        expect(seen?.prompt).toContain('确认执行');
        expect((seen?.input as { code?: string } | undefined)?.code).toBe(
            'const a = await Promise.resolve(1); return a + 1;',
        );
        expect(out).toMatchObject({ ok: true, value: 2 });
        expect(typeof out.durationMs).toBe('number');
    });

    it('用户取消 → denied:true，代码不执行', async () => {
        (globalThis as { __pageEvalRan?: boolean }).__pageEvalRan = false;
        const out = await evaluatePageInBrowser(
            'globalThis.__pageEvalRan = true; return 1;',
            { timeoutMs: 2000, maxResultChars: 16_000, askConfirm: deny },
        );
        expect(out).toMatchObject({ ok: false, denied: true, error: '用户取消了确认，未执行' });
        expect((globalThis as { __pageEvalRan?: boolean }).__pageEvalRan).toBe(false);
        delete (globalThis as { __pageEvalRan?: boolean }).__pageEvalRan;
    });

    it('console 输出收进 logs（按预算截断）；return undefined 当 null', async () => {
        const out = await evaluatePageInBrowser(
            'console.log("hi", { a: 1 }); console.warn("warn-line");',
            { timeoutMs: 2000, maxResultChars: 16_000, askConfirm: allow },
        );
        expect(out).toMatchObject({ ok: true, value: null });
        expect(out.logs).toEqual(['[log] hi {"a":1}', '[warn] warn-line']);
    });

    it('结果超过字符预算 → truncated + preview + chars（不给 value）', async () => {
        const out = await evaluatePageInBrowser('return "x".repeat(1000);', {
            timeoutMs: 2000,
            maxResultChars: 256,
            askConfirm: allow,
        });
        expect(out.ok).toBe(true);
        expect(out.truncated).toBe(true);
        expect(out.value).toBeUndefined();
        expect(out.preview?.length).toBe(256);
        expect(out.chars).toBe(1002); // JSON 字符串带双引号
    });

    it('脚本抛错 → ok:false + error；不可 JSON 序列化也回错误', async () => {
        const thrown = await evaluatePageInBrowser('throw new Error("boom");', {
            timeoutMs: 2000,
            maxResultChars: 16_000,
            askConfirm: allow,
        });
        expect(thrown).toMatchObject({ ok: false, error: 'boom' });

        const fnValue = await evaluatePageInBrowser('return () => 1;', {
            timeoutMs: 2000,
            maxResultChars: 16_000,
            askConfirm: allow,
        });
        expect(fnValue.ok).toBe(false);
        expect(fnValue.error).toContain('不可 JSON 序列化');
    });

    it('await 超时 → timedOut:true（计时从确认前就开始）', async () => {
        const startedAt = Date.now();
        const out = await evaluatePageInBrowser('await new Promise(() => {});', {
            timeoutMs: 1000,
            maxResultChars: 16_000,
            askConfirm: allow,
        });
        expect(out.ok).toBe(false);
        expect(out.timedOut).toBe(true);
        expect(Date.now() - startedAt).toBeGreaterThanOrEqual(900);
    });
});
