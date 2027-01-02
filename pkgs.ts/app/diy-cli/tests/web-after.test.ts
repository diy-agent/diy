// web-after.test.ts —— `diy web --after N` 派给新实例的 argv（2026-12-12）。
//
// 为什么单测钉这一层：`web` 是进程生命周期命令，handler 本身只能起真进程验；
// 但它最容易错的一步是 **argv 生成**，而那一步是纯函数 —— 可以钉死。
//
// 验收：
//   A1 「重启」回到原地址：`--port 0` / 未给端口 → 钉旧实例实际端口；显式非 0 端口优先
//   A2 数据根传已裁决的那份（不依赖新进程再按缺省推一遍）
//   A3 argv 与 helper 的解析端接得上（takeRestartAfter 能原样解回来）

import { describe, expect, it } from 'vitest';

import { delayedRestartArgv } from '../src/web';
import { takeRestartAfter } from '@diy-agent/diy-maintenance';

const entry = '/repo/apps/diy/build/prod/server/index.mjs';

function flagValue(argv: readonly string[], flag: string): string | undefined {
    const index = argv.indexOf(flag);
    return index < 0 ? undefined : argv[index + 1];
}

describe('delayedRestartArgv', () => {
    it('A1 没给 --port（或给了 0）→ 钉在旧实例的实际端口上', () => {
        for (const port of [undefined, 0]) {
            const argv = delayedRestartArgv({
                entry,
                seconds: 20,
                target: { pid: 42, port: 6000 },
                home: '/tmp/x',
                mode: 'production',
                overrides: { port },
            });
            expect(flagValue(argv, '--port')).toBe('6000');
            expect(flagValue(argv, '--restart-port')).toBe('6000');
        }
    });

    it('A1 显式非 0 端口优先（用户点名要新端口）', () => {
        const argv = delayedRestartArgv({
            entry,
            seconds: 5,
            target: { pid: 42, port: 5192 },
            home: '/tmp/x',
            mode: 'production',
            overrides: { port: 7000 },
        });
        expect(flagValue(argv, '--port')).toBe('7000');
        expect(flagValue(argv, '--restart-port')).toBe('7000');
    });

    it('A2 数据根用已裁决的那份（不是「看新进程怎么推」）', () => {
        const argv = delayedRestartArgv({
            entry,
            seconds: 5,
            target: { pid: 42, port: 5192 },
            home: '/tmp/sandbox',
            mode: 'production',
            overrides: {}, // 用户没给 --home
        });
        expect(flagValue(argv, '--home')).toBe('/tmp/sandbox');
        expect(flagValue(argv, '--restart-home')).toBe('/tmp/sandbox');
    });

    it('A3 与 helper 解析端接得上：计划字段原样解回，其余 argv 只剩正常参数', () => {
        const argv = delayedRestartArgv({
            entry,
            seconds: 20,
            target: { pid: 4242, port: 6000 },
            home: '/tmp/x',
            mode: 'production',
            overrides: { port: 0, launch: 'prod' },
        });
        const taken = takeRestartAfter(argv.slice(1));
        expect(taken).not.toBeNull();
        expect(taken!.plan).toEqual({ seconds: 20, victimPid: 4242, home: '/tmp/x', port: 6000 });
        // 摘干净 helper 参数之后，剩下的就是服务端认得的参数
        expect(taken!.argv).toEqual(['--mode', 'production', '--home', '/tmp/x', '--port', '6000', '--launch', 'prod']);
    });
});
