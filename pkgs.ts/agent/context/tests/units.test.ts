// 动态单元（`#18` 第一刀，2026-12-13）：单元不再只能是 core 的静态名单。
//
// 判据：
//   · 传了 `units` ⇒ map 型数据**一个 key 一个单元**，改一个只发那一条（增量检测）
//   · 没传 ⇒ 退回静态名单（老调用方行为不变）
//
// 还差一段（`#18` 下一切片）：`wire-render` 里还有几处 `path.split('.')`，
// 引号段（`files['b.md']`）走到 YAML 渲染时会被拆成两段 —— 所以下面那条渲染断言
// 现在是 `it.fails`（**预期失败**）：修好 wire-render 后它会变红，那时把它改成 `it(...)`。
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { createContextSession, DEFAULT_PRESENTATION_STRATEGY, joinPath, unitPaths } from '../src/index.js';

const schema = z.object({
    diy: z.object({ cli: z.string() }),
    files: z.record(z.string(), z.object({ content: z.string() })),
});

const providersOf = (read: () => Record<string, { content: string }>) => [
    { key: 'diy', provide: () => ({ cli: 'diy2' }) },
    { key: 'files', provide: read },
];

/** 只把 `files` 这一节按 key 拆开，其余沿用静态名单 */
const unitsWithFiles = (g: Record<string, unknown>): string[] => {
    const files = (g['files'] ?? {}) as Record<string, unknown>;
    return [...unitPaths().filter((p) => p !== 'files'), ...Object.keys(files).map((k) => joinPath(['files', k]))];
};

const sessionOf = (read: () => Record<string, { content: string }>, units?: typeof unitsWithFiles) =>
    createContextSession({
        presentation: DEFAULT_PRESENTATION_STRATEGY,
        providers: providersOf(read),
        schema,
        ...(units === undefined ? {} : { units }),
    });

describe('动态单元', () => {
    it('map 型节：改一个 key ⇒ 增量只有那一条', () => {
        let files: Record<string, { content: string }> = { 'a.md': { content: 'A' }, 'b.md': { content: 'B' } };
        const session = sessionOf(() => files, unitsWithFiles);
        session.open();

        files = { 'a.md': { content: 'A' }, 'b.md': { content: 'B2' } };
        const step = session.step();

        expect(step.delta?.paths).toEqual([joinPath(['files', 'b.md'])]);
        // 没变的那个文件不在这一步的变更里
        expect(step.delta?.paths).not.toContain(joinPath(['files', 'a.md']));
    });

    it('新增一个 key ⇒ 只有 add 那一条，老 key 不动', () => {
        let files: Record<string, { content: string }> = { 'a.md': { content: 'A' } };
        const session = sessionOf(() => files, unitsWithFiles);
        session.open();

        files = { 'a.md': { content: 'A' }, 'b.md': { content: 'B' } };
        expect(session.step().delta?.paths).toEqual([joinPath(['files', 'b.md'])]);
    });

    it('不传 units ⇒ 退回静态名单：`files` 不在名单里，比不出增量（老行为）', () => {
        let files: Record<string, { content: string }> = { 'a.md': { content: 'A' }, 'b.md': { content: 'B' } };
        const session = sessionOf(() => files);
        session.open();

        files = { 'a.md': { content: 'A' }, 'b.md': { content: 'B2' } };
        expect(session.step().delta?.paths ?? []).toEqual([]);
    });

    it('渲染出的增量文本只含那个 key（引号段当整键）', () => {
        let files: Record<string, { content: string }> = { 'a.md': { content: 'A' }, 'b.md': { content: 'B' } };
        const session = sessionOf(() => files, unitsWithFiles);
        session.open();

        files = { 'a.md': { content: 'A' }, 'b.md': { content: 'B2' } };
        const step = session.step();
        expect(step.user).toContain('B2');
        expect(step.user).not.toContain('a.md');
    });
});
