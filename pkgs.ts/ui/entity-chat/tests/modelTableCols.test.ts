// @vitest-environment happy-dom
// modelTableCols.test.ts —— 模型选择表格的列选择（2026-12-15 u5）。
//
// 口径：默认全选所有列；勾选结果存 chrome（localStorage）；坏数据 / 未知列不炸；
// 固定列（启用 / 模型）无论存了什么都在。

import { beforeEach, describe, expect, it } from 'vitest';

import { loadCols, saveCols } from '../src/components/ModelSelectPanel';

const STORAGE_KEY = 'entity-chat:model-table-cols';

beforeEach(() => {
    localStorage.clear();
});

describe('模型表格列选择', () => {
    it('没存过 = 默认勾选所有列', () => {
        const cols = loadCols();
        expect(cols.size).toBe(12);
        expect(cols.has('enable')).toBe(true);
        expect(cols.has('model')).toBe(true);
        expect(cols.has('capability')).toBe(true);
        expect(cols.has('cacheWrite')).toBe(true);
        expect(cols.has('updated')).toBe(true);
    });

    it('存了之后再读回来是同一套；固定列恒在', () => {
        saveCols(new Set(['capability', 'context']));
        expect(JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '[]')).toEqual(['capability', 'context']);
        const cols = loadCols();
        expect(cols.has('capability')).toBe(true);
        expect(cols.has('context')).toBe(true);
        expect(cols.has('enable')).toBe(true);
        expect(cols.has('model')).toBe(true);
        expect(cols.has('updated')).toBe(false);
    });

    it('坏数据 / 未知列：退回默认全列，不抛', () => {
        localStorage.setItem(STORAGE_KEY, '{oops');
        expect(loadCols().size).toBe(12);

        localStorage.setItem(STORAGE_KEY, JSON.stringify(['model', 'unknown-key', 42]));
        const cols = loadCols();
        expect(cols.has('unknown-key' as never)).toBe(false);
        expect(cols.has('enable')).toBe(true);
        expect(cols.has('updated')).toBe(false);
    });
});
