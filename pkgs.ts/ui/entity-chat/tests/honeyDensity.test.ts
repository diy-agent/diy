// @vitest-environment happy-dom
// honeyDensity.test.ts —— 蜂窝三档密度：单行 / 多行简单 / 多行丰富（u86）。
//
// 判据：
//   · 缺省仍是 two-line；旧的 one-line / two-line 存值要兼容；
//   · 新的 rich 值可用；认不出的脏值回落 two-line；
//   · 循环顺序：one-line → two-line → rich → one-line；切换写 localStorage。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const KEY = 'entity-chat:honey-density';

/** 每次按新的 localStorage 值重新载入模块（honeyDensity 在模块加载时读一次） */
async function loadModule(): Promise<typeof import('../src/nav/honeyDensity')> {
    vi.resetModules();
    return import('../src/nav/honeyDensity');
}

describe('honeyDensity：三档 + 旧值兼容（u86）', () => {
    beforeEach(() => {
        localStorage.clear();
    });
    afterEach(() => {
        localStorage.clear();
    });

    it('缺省 two-line；存过 one-line / two-line / rich 都认；脏值回落 two-line', async () => {
        expect((await loadModule()).honeyDensity()).toBe('two-line');

        localStorage.setItem(KEY, 'one-line');
        expect((await loadModule()).honeyDensity()).toBe('one-line');

        localStorage.setItem(KEY, 'two-line');
        expect((await loadModule()).honeyDensity()).toBe('two-line');

        localStorage.setItem(KEY, 'rich');
        expect((await loadModule()).honeyDensity()).toBe('rich');

        localStorage.setItem(KEY, 'wat');
        expect((await loadModule()).honeyDensity()).toBe('two-line');
    });

    it('循环切三档并落 localStorage：one-line → two-line → rich → one-line', async () => {
        localStorage.setItem(KEY, 'one-line');
        const mod = await loadModule();
        expect(mod.nextHoneyDensity('one-line')).toBe('two-line');
        expect(mod.nextHoneyDensity('two-line')).toBe('rich');
        expect(mod.nextHoneyDensity('rich')).toBe('one-line');

        expect(mod.honeyDensity()).toBe('one-line');
        mod.toggleHoneyDensity();
        expect(mod.honeyDensity()).toBe('two-line');
        expect(localStorage.getItem(KEY)).toBe('two-line');
        mod.toggleHoneyDensity();
        expect(mod.honeyDensity()).toBe('rich');
        expect(localStorage.getItem(KEY)).toBe('rich');
        mod.toggleHoneyDensity();
        expect(mod.honeyDensity()).toBe('one-line');
        expect(localStorage.getItem(KEY)).toBe('one-line');
    });

    it('三档都有界面标签（标题栏按钮 tooltip 用）', async () => {
        const mod = await loadModule();
        expect(mod.HONEY_DENSITY_LABEL).toEqual({
            'one-line': '单行',
            'two-line': '多行简单',
            rich: '多行丰富',
        });
    });
});
