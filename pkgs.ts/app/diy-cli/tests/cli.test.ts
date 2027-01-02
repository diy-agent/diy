// CLI 命令树：只验「形状 / 输出 / 退出码」——域实现（注册表 / 探活）另有单测。
//
// 为什么用 `CliApp.inProcess`：与真实入口同一条路径（mem 传输 + 同一棵 api 树），
// 但它把 out/err/exit 收进数组，不会真退进程。

import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import '@diy-agent/rpc';
import { CliApp } from '@diy-agent/rpc/cli';

import { instanceApi } from '../src/instance';

const ROW = {
    pid: 4242,
    port: 5300,
    home: '/w/run/diy/lab',
    variant: 'lab',
    env: 'development',
    launch: 'lab',
    name: null,
    worktree: '/w',
    startedAt: '2026-11-19T10:00:00.000+0800',
    updatedAt: '2026-11-19T10:00:00.000+0800',
};

const handlers = {
    instance: {
        list: () => ({ instances: [ROW] }),
        stop: async () => ({ stopped: 1, instances: [ROW] }),
        port: async () => 5300,
        home: () => '/w/run/diy/lab',
        'migrate-home': async () => ({
            status: 'none' as const,
            legacy: '/w/.diy2',
            target: '/w/.diy',
            stopped: [],
            moved: [],
            archived: null,
            linked: false,
        }),
        // `web` 是进程生命周期命令（拉起 / 复用服务端），单测只钉形状
        web: async () => ({ port: 5300, pid: 4242, home: '/w/run/diy/lab', reused: true }),
    },
};

function makeCli() {
    return CliApp.inProcess({
        name: 'diy',
        version: '0.0.1',
        scopes: [{ prefix: 'diy', api: instanceApi, handlers }],
        // instance 摊平到顶层（list / stop / port / home / web）
        cliRootPath: ['instance'],
        globalOptions: z.object({
            json: z.boolean().default(false).cliOption({ short: 'j', desc: '以 JSON 输出' }),
        }),
    });
}

describe('diy CLI（@diy-agent/rpc/cli + mem）', () => {
    it('instance 域摊平到顶层：list / stop / port / home / web / migrate-home', async () => {
        const result = await makeCli().run(['--help']);
        expect(result.code).toBe(0);
        const text = result.out.join('\n');
        for (const name of ['list', 'stop', 'port', 'home', 'web', 'migrate-home']) expect(text).toContain(name);
        // instance 的域层名不该出现在命令里
        expect(text).not.toContain('diy instance');
    });

    it('list --json 走 {ok,data} 包装', async () => {
        const result = await makeCli().run(['list', '--json']);
        expect(result.code).toBe(0);
        expect(JSON.parse(result.out.join('\n'))).toEqual({ ok: true, data: { instances: [ROW] } });
    });

    it('port 输出裸数字（脚本 `PORT=$(diy port)` 不破）', async () => {
        const result = await makeCli().run(['port']);
        expect(result.code).toBe(0);
        expect(result.out.join('\n')).toBe('5300');
    });

    it('home 输出裸路径', async () => {
        const result = await makeCli().run(['home']);
        expect(result.code).toBe(0);
        expect(result.out.join('\n')).toBe('/w/run/diy/lab');
    });

    it('web：`--home` / `--mode` 必传（default-params P0）—— 缺了是用法错，错误里给可执行提示', async () => {
        const none = await makeCli().run(['web']);
        expect(none.code).toBe(2);
        const err = none.err.join('\n');
        expect(err).toContain('--home <dir>');
        expect(err).toContain('--mode production|development|test');
        const missingMode = await makeCli().run(['web', '--home', '/tmp/x']);
        expect(missingMode.code).toBe(2);
        expect(missingMode.err.join('\n')).toContain('--mode');
    });

    it('web：--home + --mode 给全 → 通过校验（handlers 被调）', async () => {
        const ok = await makeCli().run(['web', '--home', '/tmp/x', '--mode', 'production']);
        expect(ok.code).toBe(0);
    });

    it('未知命令 → usage error（退出码 2）', async () => {
        const result = await makeCli().run(['nope']);
        expect(result.code).toBe(2);
    });

    it('facts 已退役（2026-12-22 批 10）：`diy facts brief rule` 是未知命令（退出码 2）', async () => {
        const result = await makeCli().run(['facts', 'brief', 'rule']);
        expect(result.code).toBe(2);
    });
});
