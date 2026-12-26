import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import { diy2DirOf, serverArgvOf, serverEntryOf, serverEnvOf, webDirOf } from '../src/shell';

describe('薄壳路径与启动参数', () => {
    it('打包态从 Resources/diy 取产物，开发态从仓内 apps/diy2 取', () => {
        const packaged = diy2DirOf({ packaged: true, resourcesPath: '/App/Contents/Resources', appPath: '/asar/app' });
        expect(packaged).toBe(join('/App/Contents/Resources', 'diy'));

        const dev = diy2DirOf({
            packaged: false,
            resourcesPath: '/unused',
            appPath: '/repo/pkgs.ts/app/diy',
        });
        expect(dev).toBe(resolve('/repo/pkgs.ts/app/diy', '../../..', 'apps', 'diy2'));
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
