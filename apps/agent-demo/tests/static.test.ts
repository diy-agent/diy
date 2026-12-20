import { join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { staticFileOf } from '../static';

describe('staticFileOf', () => {
    const dist = resolve('/tmp/demo/dist');

    it('普通路径映射到 dist 内', () => {
        expect(staticFileOf(dist, '/index.html')).toBe(join(dist, 'index.html'));
        expect(staticFileOf(dist, '/assets/app.js')).toBe(join(dist, 'assets', 'app.js'));
    });

    it('越界（../）返回 undefined', () => {
        expect(staticFileOf(dist, '/../secret.txt')).toBeUndefined();
        expect(staticFileOf(dist, '/assets/../../secret.txt')).toBeUndefined();
    });

    it('共同前缀的兄弟目录（dist-evil）不算在 dist 内', () => {
        expect(staticFileOf('/tmp/demo/dist', '/../dist-evil/x.js')).toBeUndefined();
    });

    it('等于 dist 根 / 空路径返回 undefined', () => {
        expect(staticFileOf(dist, '/')).toBeUndefined();
        expect(staticFileOf(dist, '')).toBeUndefined();
    });
});
