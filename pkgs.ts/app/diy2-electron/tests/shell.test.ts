import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
    diy2DirOf,
    earlyHomeOf,
    serverArgvOf,
    serverEntryOf,
    serverEnvOf,
    waitForInstance,
    webDirOf,
} from '../src/shell';

describe('薄壳路径与启动参数', () => {
    it('打包态从 Resources/diy2 取产物，开发态从仓内 apps/diy2 取', () => {
        const packaged = diy2DirOf({ packaged: true, resourcesPath: '/App/Contents/Resources', appPath: '/asar/app' });
        expect(packaged).toBe(join('/App/Contents/Resources', 'diy2'));

        const dev = diy2DirOf({
            packaged: false,
            resourcesPath: '/unused',
            appPath: '/repo/pkgs.ts/app/diy2-electron',
        });
        expect(dev).toBe(resolve('/repo/pkgs.ts/app/diy2-electron', '../../..', 'apps', 'diy2'));
    });

    it('server / web 产物路径与 diy2 的 build/prod 约定一致', () => {
        const dir = '/x/diy2';
        expect(serverEntryOf(dir)).toBe(join('/x/diy2', 'build/prod/server/index.mjs'));
        expect(webDirOf(dir)).toBe(join('/x/diy2', 'build/prod/web'));
    });

    it('server argv 固定 production + prod，其余配置原样转', () => {
        expect(serverArgvOf({ home: '/tmp/h', port: 6100, name: 'demo' })).toEqual([
            '--mode',
            'production',
            '--launch',
            'prod',
            '--home',
            '/tmp/h',
            '--port',
            '6100',
            '--name',
            'demo',
        ]);
    });

    it('server 环境带 ELECTRON_RUN_AS_NODE=1，且不继承 agent 标记', () => {
        const env = serverEnvOf({ PATH: '/bin', DIY_AGENT_HOSTED: '1' });
        expect(env['ELECTRON_RUN_AS_NODE']).toBe('1');
        expect(env['DIY_AGENT_HOSTED']).toBeUndefined();
        expect(env['PATH']).toBe('/bin');
    });
});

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
                return calls >= 2 ? { pid: 42, port: 5192, home: '/h' } : null;
            },
            timeoutMs: 5000,
            pollMs: 1,
        });
        expect(got).toEqual({ pid: 42, port: 5192, home: '/h' });
        expect(calls).toBe(2);
    });

    it('自己起的子进程提前退出 → 立刻返回 null（不等超时）', async () => {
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
