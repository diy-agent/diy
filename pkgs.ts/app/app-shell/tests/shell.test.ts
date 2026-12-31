import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
    cdpConfigFromEnv,
    earlyHomeOf,
    navigationDecision,
    originOfUrl,
    readDevToolsPort,
    waitForDevToolsPort,
    waitForInstance,
    windowDefaultsFor,
} from '../src/shell';

describe('earlyHomeOf（任何 await 之前定 userData）', () => {
    it('--home <dir> / --home=<dir> 都认', () => {
        expect(earlyHomeOf(['--home', '/tmp/a'], '/fallback')).toBe(resolve('/tmp/a'));
        expect(earlyHomeOf(['--home=/tmp/b', '--port', '1'], '/fallback')).toBe(resolve('/tmp/b'));
    });

    it('没给就用 fallback', () => {
        expect(earlyHomeOf(['--port', '5192'], '/tmp/fallback')).toBe(resolve('/tmp/fallback'));
    });
});

describe('waitForInstance', () => {
    it('探活命中即返回', async () => {
        let calls = 0;
        const got = await waitForInstance({
            probe: async () => {
                calls += 1;
                return calls >= 2 ? { pid: 42, port: 5192 } : null;
            },
            timeoutMs: 5000,
            pollMs: 1,
        });
        expect(got).toEqual({ pid: 42, port: 5192 });
        expect(calls).toBe(2);
    });

    it('自己起的进程提前退出 → 立刻返回 null（不等超时）', async () => {
        let alive = true;
        const got = await waitForInstance({
            probe: async () => {
                alive = false;
                return null;
            },
            timeoutMs: 5000,
            pollMs: 1,
            isAlive: () => alive,
        });
        expect(got).toBeNull();
    });

    it('超时返回 null', async () => {
        const got = await waitForInstance({ probe: async () => null, timeoutMs: 20, pollMs: 5 });
        expect(got).toBeNull();
    });
});

describe('CDP env 解析（只有设了 env 才开）', () => {
    it('没给 env 名 / env 未设 → 不开', () => {
        expect(cdpConfigFromEnv({}, 'APP_CDP_PORT')).toEqual({ enabled: false, flagPort: '', explicitPort: null });
        expect(cdpConfigFromEnv({ APP_CDP_PORT: '9222' }, undefined).enabled).toBe(false);
    });

    it('空串 / 0 → 端口 0（Chromium 挑，之后从 DevToolsActivePort 回填）', () => {
        expect(cdpConfigFromEnv({ APP_CDP_PORT: '' }, 'APP_CDP_PORT')).toEqual({
            enabled: true,
            flagPort: '0',
            explicitPort: null,
        });
        expect(cdpConfigFromEnv({ APP_CDP_PORT: '0' }, 'APP_CDP_PORT').explicitPort).toBeNull();
    });

    it('显式端口 → 用该端口', () => {
        expect(cdpConfigFromEnv({ APP_CDP_PORT: '9222' }, 'APP_CDP_PORT')).toEqual({
            enabled: true,
            flagPort: '9222',
            explicitPort: 9222,
        });
    });

    it('非法值 → 不开', () => {
        expect(cdpConfigFromEnv({ APP_CDP_PORT: 'abc' }, 'APP_CDP_PORT').enabled).toBe(false);
        expect(cdpConfigFromEnv({ APP_CDP_PORT: '70000' }, 'APP_CDP_PORT').enabled).toBe(false);
    });
});

describe('readDevToolsPort / waitForDevToolsPort', () => {
    const dirs: string[] = [];
    afterEach(async () => {
        for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
    });

    it('读第一行端口；文件不存在 → null', async () => {
        const dir = await mkdtemp(join(tmpdir(), 'app-shell-cdp-'));
        dirs.push(dir);
        expect(await readDevToolsPort(dir)).toBeNull();
        await writeFile(join(dir, 'DevToolsActivePort'), '51234\n/devtools/browser/abc\n', 'utf8');
        expect(await readDevToolsPort(dir)).toBe(51234);
    });

    it('轮询到端口出现', async () => {
        const dir = await mkdtemp(join(tmpdir(), 'app-shell-cdp-'));
        dirs.push(dir);
        setTimeout(() => {
            void writeFile(join(dir, 'DevToolsActivePort'), '61234\n', 'utf8');
        }, 10);
        expect(await waitForDevToolsPort(dir, 1000, 5)).toBe(61234);
    });
});

describe('windowDefaultsFor', () => {
    it('缺省值 + 覆盖', () => {
        expect(windowDefaultsFor('diy')).toEqual({
            title: 'diy',
            width: 1200,
            height: 800,
            minWidth: 800,
            minHeight: 600,
            backgroundColor: '#ffffff',
        });
        expect(windowDefaultsFor('demo', { title: 'demo — 工具', width: 1440 }).title).toBe('demo — 工具');
    });
});

describe('导航护栏（will-navigate 判据）', () => {
    const HOME = 'http://127.0.0.1:5192';

    it('同源导航放行（应用自己的 SPA 内跳）', () => {
        expect(navigationDecision('http://127.0.0.1:5192/workbench/x', HOME)).toEqual({ allow: true, external: false });
    });

    it('外站 https → 拦，并交系统浏览器打开', () => {
        expect(navigationDecision('https://example.com/a', HOME)).toEqual({ allow: false, external: true });
        expect(navigationDecision('http://example.com/a', HOME)).toEqual({ allow: false, external: true });
    });

    it('端口不同 / host 不同 → 不算同源', () => {
        expect(navigationDecision('http://127.0.0.1:5193/', HOME).allow).toBe(false);
        expect(navigationDecision('http://localhost:5192/', HOME).allow).toBe(false);
    });

    it('file: / javascript: / data: → 拦且不交给系统浏览器', () => {
        for (const url of ['file:///etc/passwd', 'javascript:alert(1)', 'data:text/html,<h1>x</h1>']) {
            expect(navigationDecision(url, HOME)).toEqual({ allow: false, external: false });
        }
    });

    it('没有允许源（恢复窗等）→ 一切导航都拦', () => {
        expect(navigationDecision('http://127.0.0.1:5192/', null).allow).toBe(false);
    });

    it('非法 URL → 拦', () => {
        expect(navigationDecision('not a url', HOME).allow).toBe(false);
    });
});

describe('originOfUrl', () => {
    it('取 http(s) 的 origin；data: / 非法 URL → null', () => {
        expect(originOfUrl('http://127.0.0.1:5192/x')).toBe('http://127.0.0.1:5192');
        expect(originOfUrl('data:text/html,x')).toBeNull();
        expect(originOfUrl('bad')).toBeNull();
    });
});

describe('ESM 产物可用性（Node 直接 import dist）', () => {
    it('源码相对 import / export 带显式 .js 后缀（否则 tsc emit 后 ERR_MODULE_NOT_FOUND）', async () => {
        const src = await readFile(new URL('../src/index.ts', import.meta.url), 'utf8');
        const specs = [...src.matchAll(/(?:from|import)\s+['"](\.[^'"]+)['"]/g)].map((m) => m[1]);
        expect(specs.length).toBeGreaterThan(0);
        for (const spec of specs) expect(spec?.endsWith('.js')).toBe(true);
    });
});
