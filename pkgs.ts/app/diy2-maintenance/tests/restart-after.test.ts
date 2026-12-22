// restart-after.test.ts —— 「延迟重启」的执行端（2026-12-12 事故的正解）。
//
// 事故根因是**没有受支持的接口**：调用方需要「这一轮结束后换掉自己」，
// 而 `diy2 web --restart` 是同步的（先杀调用者）。有人于是用 launchctl submit，
// 但它的 job 默认 keepalive —— 一次延迟重启变成每 21 秒一轮的风暴。
//
// 这里的验收：
//   R1 helper 参数被摘掉，其余 argv **原样**保留（端口 / 数据根不许被改写）
//   R2 参数不合法就抛错（不许静默当普通启动 —— 那样端口会撞）
//   R3 旧进程先礼后兵：SIGTERM，到点才 SIGKILL，绝不无限等
//   R4 没有旧实例时就是「睡一下再起」，不报错

import { describe, expect, it } from 'vitest';

import {
    RESTART_AFTER_FLAG,
    RESTART_HOME_FLAG,
    RESTART_KILL_FLAG,
    RESTART_PORT_FLAG,
    describeChain,
    describeLauncher,
    runDelayedRestart,
    takeRestartAfter,
    waitVictimGone,
} from '../src/restart-after';
import type { ParentChain } from '@diy-agent/diy2-runtime';

describe('takeRestartAfter', () => {
    it('没有 helper 参数 → null（普通启动零成本）', () => {
        expect(takeRestartAfter(['--home', '/tmp/x'])).toBeNull();
    });

    it('摘掉 `--restart-after N --restart-kill PID`，其余 argv 原样保留', () => {
        const taken = takeRestartAfter([
            RESTART_AFTER_FLAG,
            '20',
            RESTART_KILL_FLAG,
            '4242',
            '--home',
            '/tmp/x',
            '--port',
            '5192',
        ]);
        expect(taken).not.toBeNull();
        expect(taken!.plan).toEqual({ seconds: 20, victimPid: 4242, home: null, port: null });
        expect(taken!.argv).toEqual(['--home', '/tmp/x', '--port', '5192']);
    });

    it('两个 flag 挨着、顺序反过来也能摘干净', () => {
        const taken = takeRestartAfter([RESTART_KILL_FLAG, '7', RESTART_AFTER_FLAG, '3', '--home', '/h']);
        expect(taken!.plan).toEqual({ seconds: 3, victimPid: 7, home: null, port: null });
        expect(taken!.argv).toEqual(['--home', '/h']);
    });

    it('没有 --restart-kill → victimPid=null（只延迟，不停人）', () => {
        const taken = takeRestartAfter([RESTART_AFTER_FLAG, '5', '--home', '/h']);
        expect(taken!.plan.victimPid).toBeNull();
        expect(taken!.argv).toEqual(['--home', '/h']);
    });

    it('带上数据根与端口（到点前复核身份用），一起摘干净', () => {
        const taken = takeRestartAfter([
            RESTART_AFTER_FLAG,
            '20',
            RESTART_KILL_FLAG,
            '4242',
            RESTART_HOME_FLAG,
            '/tmp/x',
            RESTART_PORT_FLAG,
            '6000',
            '--home',
            '/tmp/x',
        ]);
        expect(taken!.plan).toEqual({ seconds: 20, victimPid: 4242, home: '/tmp/x', port: 6000 });
        expect(taken!.argv).toEqual(['--home', '/tmp/x']);
    });

    it('端口不合法 → 抛错（复核身份靠它，不许静默忽略）', () => {
        expect(() => takeRestartAfter([RESTART_AFTER_FLAG, '5', RESTART_PORT_FLAG, '0'])).toThrow(/端口/);
        expect(() => takeRestartAfter([RESTART_AFTER_FLAG, '5', RESTART_PORT_FLAG, 'x'])).toThrow(/端口/);
    });

    it('秒数 / pid 不合法 → 抛错（静默当普通启动会撞端口）', () => {
        expect(() => takeRestartAfter([RESTART_AFTER_FLAG, 'abc'])).toThrow(/秒数/);
        expect(() => takeRestartAfter([RESTART_AFTER_FLAG, '99999'])).toThrow(/秒数/);
        expect(() => takeRestartAfter([RESTART_AFTER_FLAG, '5', RESTART_KILL_FLAG, 'x'])).toThrow(/pid/);
    });
});

describe('waitVictimGone', () => {
    it('旧进程已经没了 → gone，不发信号', async () => {
        const signals: string[] = [];
        const outcome = await waitVictimGone(9, {
            isAlive: () => false,
            signal: (_pid, kind) => signals.push(kind),
            sleep: () => Promise.resolve(),
        });
        expect(outcome).toBe('gone');
        expect(signals).toEqual([]);
    });

    it('SIGTERM 之后自己退了 → gone（不补刀）', async () => {
        const signals: string[] = [];
        let calls = 0;
        const outcome = await waitVictimGone(9, {
            isAlive: () => {
                calls += 1;
                return calls === 1; // 第一次问：还活着；之后：已退
            },
            signal: (_pid, kind) => signals.push(kind),
            sleep: () => Promise.resolve(),
        });
        expect(outcome).toBe('gone');
        expect(signals).toEqual(['SIGTERM']);
    });

    it('补刀之后才死 → killed（调用方据此区分「自己退的」与「被我们杀的」）', async () => {
        const signals: string[] = [];
        let checks = 0;
        const outcome = await waitVictimGone(9, {
            isAlive: () => {
                checks += 1;
                return checks <= 3; // 前几次还活着，补刀后下一次问就没了
            },
            signal: (_pid, kind) => signals.push(kind),
            sleep: () => Promise.resolve(),
            hardKillAfterMs: 0,
            timeoutMs: 10_000,
            pollMs: 0,
        });
        expect(outcome).toBe('killed');
        expect(signals).toEqual(['SIGTERM', 'SIGKILL']);
    });

    it('不配合的进程：先 SIGTERM，到点再 SIGKILL（不直接杀）', async () => {
        const signals: string[] = [];
        const outcome = await waitVictimGone(9, {
            isAlive: () => true,
            signal: (_pid, kind) => signals.push(kind),
            sleep: () => Promise.resolve(),
            hardKillAfterMs: 0,
            timeoutMs: 0,
        });
        expect(outcome).toBe('timeout');
        expect(signals).toEqual(['SIGTERM', 'SIGKILL']);
    });

    it('pid 缺省 / ≤1 → none（没有可停的东西）', async () => {
        expect(await waitVictimGone(null)).toBe('none');
        expect(await waitVictimGone(1)).toBe('none');
    });
});

describe('runDelayedRestart', () => {
    it('秒数 0 + 没有旧实例 → 立即继续（不报错）', async () => {
        expect(await runDelayedRestart({ seconds: 0, victimPid: null, home: null, port: null })).toBe('none');
    });

    it('睡醒发现目标已被停掉 → none（入口据此不启动：别把刚停的实例又拉起来）', async () => {
        const outcome = await runDelayedRestart(
            { seconds: 0, victimPid: 9, home: null, port: null },
            { isAlive: () => false },
        );
        expect(outcome).toBe('none');
    });

    it('身份对不上（pid 被系统复用 / 端口换人）→ mismatch，绝不盲杀', async () => {
        const killed: string[] = [];
        const outcome = await runDelayedRestart(
            { seconds: 0, victimPid: 9, home: '/tmp/x', port: 6000 },
            {
                isAlive: () => true,
                signal: (_pid, kind) => killed.push(kind),
                verify: () => Promise.resolve(false),
                sleep: () => Promise.resolve(),
            },
        );
        expect(outcome).toBe('mismatch');
        expect(killed).toEqual([]); // 一个信号都没发
    });
});

describe('启动行展示', () => {
    const chain: ParentChain = {
        hops: [
            { pid: 100, command: 'node ./bin/diy2 web --detach --restart' },
            { pid: 50, command: 'bash -c sleep 20' },
        ],
        fromLaunchd: true,
    };

    it('父链 → `子 ← 父 ← launchd`，长命令截断', () => {
        expect(describeChain(chain)).toBe('node ./bin/diy2 web --detach --restart ← bash -c sleep 20 ← launchd');
        const long = { ...chain, hops: [{ pid: 1, command: 'x'.repeat(200) }] };
        expect(describeChain(long)).toContain('…');
    });

    it('只有 pid 1 的父链说清「父进程已退出」，不冒充守护', () => {
        expect(describeChain({ hops: [], fromLaunchd: true })).toContain('父进程已退出');
        expect(describeChain({ hops: [], fromLaunchd: false })).toContain('未知');
    });

    it('`--after` 派出的进程先说清来源，再附父链', () => {
        const plan = { seconds: 20, victimPid: 9, home: '/tmp/x', port: 6000 };
        const text = describeLauncher({ hops: [], fromLaunchd: true }, plan);
        expect(text.startsWith('diy2 web --after 20s')).toBe(true);
        expect(text).toContain('父链：launchd');
    });
});
