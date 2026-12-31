// provider.test.ts —— 上下文 provider 装配的契约校验：provider 的值必须与 zod 契约一致，
// 多给的字段要报错、不能被 zod 静默 strip（Work #326 u1）。
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { assembleFromProviders } from '../src/provider';

const schema = z.object({
    task: z.object({
        title: z.string().describe('标题'),
        work: z.string().optional().describe('work id'),
    }),
    self: z.object({ tokens: z.number() }),
});

const taskOf = (value: Record<string, unknown>) => ({ key: 'task', provide: () => value });
const selfOf = (value: Record<string, unknown>) => ({ key: 'self', provide: () => value });

function caught(fn: () => unknown): Error & { cause?: { code?: string } } {
    try {
        fn();
    } catch (error) {
        return error as Error & { cause?: { code?: string } };
    }
    throw new Error('预期抛错，但没有抛');
}

describe('assembleFromProviders：provider 的值必须与契约一致（不静默漂移）', () => {
    it('契约没声明的字段 → 抛错并指出字段路径（不是被 zod 静默丢掉）', () => {
        const error = caught(() =>
            assembleFromProviders([taskOf({ title: '正文', children: ['x'] }), selfOf({ tokens: 1 })], schema),
        );
        expect(error.message).toContain('task.children');
        expect(error.cause?.code).toBe('context/unknown-field');
    });

    it('嵌套在数组 / 对象里的未声明字段也检出', () => {
        const nested = z.object({
            items: z.array(z.object({ id: z.string() })),
            meta: z.object({ v: z.string() }),
        });
        const error = caught(() =>
            assembleFromProviders(
                [
                    { key: 'items', provide: () => [{ id: 'a', extra: 1 }] },
                    { key: 'meta', provide: () => ({ v: '1', why: 'x' }) },
                ],
                nested,
            ),
        );
        expect(error.message).toContain('items[0].extra');
        expect(error.message).toContain('meta.why');
    });

    it('类型不符 / 缺必填字段 → 抛错（zod 校验本身，不吞）', () => {
        expect(() =>
            assembleFromProviders([taskOf({ title: 1 }), selfOf({ tokens: 1 })], schema),
        ).toThrow();
        expect(() => assembleFromProviders([taskOf({}), selfOf({ tokens: 1 })], schema)).toThrow();
    });

    it('合法值（含可选字段缺席 / 显式 undefined）照常通过', () => {
        const out = assembleFromProviders(
            [taskOf({ title: '正文', work: undefined }), selfOf({ tokens: 2 })],
            schema,
        );
        expect(out).toEqual({ task: { title: '正文' }, self: { tokens: 2 } });
    });

    it('provider 键不在契约里 → 照旧抛错（既有行为）', () => {
        const error = caught(() =>
            assembleFromProviders([taskOf({ title: 't' }), selfOf({ tokens: 1 }), { key: 'nope', provide: () => 1 }], schema),
        );
        expect(error.cause?.code).toBe('context/unknown-key');
    });
});
