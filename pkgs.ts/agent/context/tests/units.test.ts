// 动态单元（`#18` 第一刀，2026-12-13；2026-12-27 单元节点改版）：单元 = provider 键（缺省）
// 或调用方给的 places（map 型节一个 key 一个单元）。
//
// 判据：
//   · 传了 `units` ⇒ map 型数据**一个 key 一个单元**，改一个只发那一条（增量检测）
//   · 没传 ⇒ 每 provider 一个单元（顶层键）—— `files` 整节一个单元，改一个 key 只发那一条（深 diff）
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { createContextSession, DEFAULT_PRESENTATION_STRATEGY, joinPath } from '../src/index.js';

const schema = z.object({
    diy: z.object({ cli: z.string() }),
    files: z.record(z.string(), z.object({ content: z.string() })),
});

const providersOf = (read: () => Record<string, { content: string }>) => [
    { key: 'diy', provide: () => ({ cli: 'diy2' }) },
    { key: 'files', provide: read },
];

/** 只把 `files` 这一节按 key 拆开（path 落在单元节点里：files.vars['a.md']），其余顶层键一个单元 */
const unitsWithFiles = (nodes: Record<string, unknown>): string[] => {
    const node = nodes['files'] as { vars?: Record<string, unknown> } | undefined;
    const files = node?.vars ?? {};
    return [
        ...Object.keys(nodes).filter((k) => k !== 'files'),
        ...Object.keys(files).map((k) => joinPath(['files', 'vars', k])),
    ];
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

        expect(step.delta?.paths).toEqual([joinPath(['files', 'vars', 'b.md'])]);
        // 没变的那个文件不在这一步的变更里
        expect(step.delta?.paths).not.toContain(joinPath(['files', 'vars', 'a.md']));
    });

    it('新增一个 key ⇒ 只有 add 那一条，老 key 不动', () => {
        let files: Record<string, { content: string }> = { 'a.md': { content: 'A' } };
        const session = sessionOf(() => files, unitsWithFiles);
        session.open();

        files = { 'a.md': { content: 'A' }, 'b.md': { content: 'B' } };
        expect(session.step().delta?.paths).toEqual([joinPath(['files', 'vars', 'b.md'])]);
    });

    it('不传 units ⇒ 每 provider 一个单元（顶层键）：改 key 只发那一条 diff（path 带 vars 前缀）', () => {
        let files: Record<string, { content: string }> = { 'a.md': { content: 'A' }, 'b.md': { content: 'B' } };
        const session = sessionOf(() => files);
        session.open();

        files = { 'a.md': { content: 'A' }, 'b.md': { content: 'B2' } };
        const step = session.step();
        expect(step.delta?.paths).toEqual(['files']);
        expect(step.delta?.updates.files).toEqual({ changes: [{ path: ['vars', 'b.md', 'content'], set: 'B2' }] });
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
