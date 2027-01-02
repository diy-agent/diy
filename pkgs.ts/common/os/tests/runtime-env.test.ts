// tests/os/runtime-env.test.ts
// 🎯 子进程环境：在 Electron 里 fork 的 Node 子进程必须带 ELECTRON_RUN_AS_NODE=1（否则当 Electron 起壳）。

import { describe, expect, it } from 'vitest';

import { nodeChildEnv } from '../src/index.js';

describe('nodeChildEnv', () => {
    it('Electron 里：补 ELECTRON_RUN_AS_NODE=1（不改进传对象）', () => {
        const input = { FOO: '1' };
        const out = nodeChildEnv(input, true);
        expect(out).toEqual({ FOO: '1', ELECTRON_RUN_AS_NODE: '1' });
        expect(input).toEqual({ FOO: '1' });
    });

    it('普通 Node：原样返回（同一个对象，不拷贝）', () => {
        const input = { FOO: '1' };
        expect(nodeChildEnv(input, false)).toBe(input);
        expect(nodeChildEnv(input, false)).toEqual({ FOO: '1' });
    });
});
