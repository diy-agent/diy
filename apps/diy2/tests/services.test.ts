// services.test.ts —— 受管外部服务（##63）。
//
// 判据（每条都对着一个真会出事的情形）：
//   S1 登记解析：缺 command = 不存在（不是「用缺省命令」）；占位展开；缺省值不吞掉端口
//   S2 lsof 输出解析：第一条记录就是占端口的人；解析不出 = null
//   S3 状态现算：pid 活着 + 端口在听 = running（owned）；端口在听但不是我起的 = 认领（owned=false）
//   S4 起服务：真起一个 node 小服务 → running；停掉 → stopped 且端口释放
//   S5 端口被别人占着：报 blocked **带占用者**，不抢占、不重复起
//   S6 autoStart：只拉 autoStart=true 的；停掉时只清 pid 文件，状态记 stopped
//
// 为什么用真进程：这套东西的价值全在「端口 / pid 的真实行为」上，mock 掉的正是要验的部分。

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { resolveMonitorConfig } from '../server/monitor-config';
import {
    autoStartServices,
    listServices,
    logPath,
    parseLsofOwner,
    parseServiceDecl,
    portListening,
    readServiceDecl,
    runDir,
    runningServiceDsn,
    serviceLog,
    superviseServices,
    serviceStatus,
    startService,
    stopService,
    restartService,
    updateServiceConfig,
    writeServiceDecl,
    type ServiceDecl,
} from '../server/services';

/** pid 还活着吗（只用来断言「那个外人被杀了」） */
function killZero(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
    }
}

let deviceHome: string;
let cleanups: (() => Promise<void>)[] = [];

beforeEach(() => {
    deviceHome = mkdtempSync(join(tmpdir(), 'diy2-svc-'));
    cleanups = [];
});

afterEach(async () => {
    // 清理失败必须吵：这里原来是 `.catch(() => undefined)`，静默吞掉一切 ——
    // 8 天里 28 个测试桩就这么漏成了孤儿进程（每个约 29MB），谁也不知道。
    const failed: string[] = [];
    for (const fn of cleanups.reverse()) {
        try {
            await fn();
        } catch (error) {
            failed.push((error as Error).message);
        }
    }
    if (failed.length > 0) {
        console.error(`[services.test] 清理失败 ${String(failed.length)} 条：${failed.join(' | ')}`);
    }
    rmSync(deviceHome, { recursive: true, force: true });
});

function decl(overrides: Partial<ServiceDecl> & { name: string }): ServiceDecl {
    return {
        desc: '',
        command: process.execPath,
        args: [],
        cwd: deviceHome,
        port: null,
        path: '/',
        autoStart: true,
        stopWithApp: false,
        env: {},
        startTimeoutMs: 5_000,
        dsn: '',
        url: '',
        usage: '',
        ...overrides,
    };
}

/** 一个只回 200 的 http 服务（用 node 自己起，不引第三方） */
const serverScript = `require('node:http').createServer((q,s)=>s.end('ok')).listen(Number(process.env.PORT),'127.0.0.1')`;
/** 「别人占着这个端口」的替身：任何路径都回 404（健康探测必然不通） */
const squatterScript = `require('node:http').createServer((q,s)=>{s.statusCode=404;s.end('no')}).listen(Number(process.env.PORT),'127.0.0.1')`;

function httpService(name: string, port: number): ServiceDecl {
    return decl({ name, port, args: ['-e', serverScript], env: { PORT: String(port) }, desc: 'test http' });
}

describe('S1 登记解析', () => {
    it('缺 command ⇒ null（当不存在）', () => {
        expect(parseServiceDecl('x', { args: ['-v'] }, '/tmp/h')).toBeNull();
        expect(parseServiceDecl('x', null, '/tmp/h')).toBeNull();
        expect(parseServiceDecl('x', { command: '   ' }, '/tmp/h')).toBeNull();
    });

    it('缺省值：autoStart 缺省 true、stopWithApp 缺省 false、cwd 缺省服务目录', () => {
        const parsed = parseServiceDecl('x', { command: 'node' }, '/tmp/h');
        expect(parsed).toMatchObject({
            name: 'x',
            autoStart: true,
            stopWithApp: false,
            cwd: '/tmp/h/services/x',
            port: null,
            path: '/',
        });
        // 显式 false 才关
        expect(parseServiceDecl('x', { command: 'node', autoStart: false }, '/tmp/h')?.autoStart).toBe(false);
    });

    it('占位展开：命令 / 参数 / 环境变量都认设备根与服务目录', () => {
        const parsed = parseServiceDecl(
            'bugsink',
            {
                command: '${DIY2_SERVICE_DIR}/venv/bin/python',
                args: ['-m', 'bugsink', '--data', '${DIY2_DEVICE_HOME}/monitor/bugsink'],
                env: { DATA_DIR: '${DIY2_SERVICE_DIR}/data' },
            },
            '/tmp/h',
        );
        expect(parsed?.command).toBe('/tmp/h/services/bugsink/venv/bin/python');
        expect(parsed?.args).toEqual(['-m', 'bugsink', '--data', '/tmp/h/monitor/bugsink']);
        expect(parsed?.env['DATA_DIR']).toBe('/tmp/h/services/bugsink/data');
    });

    it('端口写错（0 / 负数 / 非数）当作没端口，而不是当成 0', () => {
        expect(parseServiceDecl('x', { command: 'node', port: 0 }, '/tmp/h')?.port).toBeNull();
        expect(parseServiceDecl('x', { command: 'node', port: '8765' }, '/tmp/h')?.port).toBeNull();
        expect(parseServiceDecl('x', { command: 'node', port: 8765 }, '/tmp/h')?.port).toBe(8765);
    });
});

describe('S2 lsof 解析', () => {
    it('第一条 p/c/n 就是占端口的人', () => {
        expect(parseLsofOwner('p111\ncnode\nn*:8765\np222\ncli\nn*:8765\n')).toEqual({ pid: 111, command: 'node' });
    });

    it('空输出 / 没解析到 ⇒ null', () => {
        expect(parseLsofOwner('')).toBeNull();
        expect(parseLsofOwner('cnode\nn*:8765\n')).toBeNull();
    });
});

describe('S3 状态现算', () => {
    it('没起来 = stopped，不是 failed（失败得有留档）', async () => {
        await writeServiceDecl(deviceHome, httpService('a', 0));
        const status = await serviceStatus(deviceHome, 'a');
        expect(status).toMatchObject({ name: 'a', state: 'stopped', pid: null, owned: false });
    });

    it('没有登记 = null（不是一行幽灵）', async () => {
        expect(await serviceStatus(deviceHome, 'nope')).toBeNull();
        expect(await listServices(deviceHome)).toEqual([]);
    });
});

describe('S4 真起一个服务', () => {
    it('起 → running（owned）→ 停 → stopped 且端口释放', async () => {
        const port = 39_000 + Math.floor(Math.random() * 500);
        await writeServiceDecl(deviceHome, httpService('web', port));
        const started = await startService(deviceHome, 'web');
        cleanups.push(() => stopService(deviceHome, 'web', { force: true }).then(() => undefined));

        expect(started.state).toBe('running');
        expect(started.owned).toBe(true);
        expect(started.pid).not.toBeNull();
        expect(await portListening(port, '127.0.0.1', 300)).toBe(true);

        const stopped = await stopService(deviceHome, 'web');
        expect(stopped.state).toBe('stopped');
        expect(stopped.pid).toBeNull();
        // 端口要真的释放（不是只把 pid 文件删了）
        await expect.poll(() => portListening(port, '127.0.0.1', 300), { timeout: 5_000 }).toBe(false);
    }, 20_000);

    it('已经在跑时再 start 是认领，不起第二个（pid 不变）', async () => {
        const port = 39_500 + Math.floor(Math.random() * 500);
        await writeServiceDecl(deviceHome, httpService('web', port));
        const first = await startService(deviceHome, 'web');
        cleanups.push(() => stopService(deviceHome, 'web', { force: true }).then(() => undefined));
        const again = await startService(deviceHome, 'web');
        expect(again.pid).toBe(first.pid);
        expect(again.state).toBe('running');
    }, 20_000);

    it('日志落在 <服务目录>/run/service.log', async () => {
        const port = 40_000 + Math.floor(Math.random() * 500);
        await writeServiceDecl(
            deviceHome,
            decl({
                name: 'shout',
                port,
                args: ['-e', `console.log('hello-service');${serverScript}`],
                env: { PORT: String(port) },
            }),
        );
        await startService(deviceHome, 'shout');
        cleanups.push(() => stopService(deviceHome, 'shout', { force: true }).then(() => undefined));
        await expect.poll(() => serviceLog(deviceHome, 'shout', 20)).toContain('hello-service');
        expect(logPath(deviceHome, 'shout')).toContain(join('services', 'shout', 'run'));
    }, 20_000);
});

describe('S5 端口被别人占着', () => {
    it('报 blocked + 占用者 pid，不抢占', async () => {
        const port = 40_500 + Math.floor(Math.random() * 500);
        // 一个「不是本应用起的」监听者：直接起一个 node 进程占住端口（不写 pid 文件）
        const squatter = (await import('node:child_process')).spawn(process.execPath, ['-e', squatterScript], {
            env: { ...process.env, PORT: String(port) },
            stdio: 'ignore',
        });
        cleanups.push(async () => {
            squatter.kill('SIGKILL');
        });
        await expect.poll(() => portListening(port, '127.0.0.1', 300), { timeout: 5_000 }).toBe(true);

        // 登记里让「健康探测」失败：path 指向 404 —— 于是模块认为占着端口的不是它要的那个服务
        await writeServiceDecl(deviceHome, {
            ...httpService('web', port),
            path: '/nope',
            args: ['-e', 'process.exit(1)'],
        });
        const status = await startService(deviceHome, 'web', { waitMs: 2_000 });
        expect(status.state).toBe('blocked');
        expect(status.message).toContain('占着');
        expect(status.message).toContain(String(squatter.pid));
        // 没起第二个：端口上仍是原来那个 pid
        expect(await portListening(port, '127.0.0.1', 300)).toBe(true);
    }, 20_000);

    it('停别人起的进程要 --force，否则只报 blocked 不动手', async () => {
        const port = 41_000 + Math.floor(Math.random() * 500);
        const squatter = (await import('node:child_process')).spawn(process.execPath, ['-e', squatterScript], {
            env: { ...process.env, PORT: String(port) },
            stdio: 'ignore',
        });
        cleanups.push(async () => {
            squatter.kill('SIGKILL');
        });
        await expect.poll(() => portListening(port, '127.0.0.1', 300), { timeout: 5_000 }).toBe(true);

        await writeServiceDecl(deviceHome, httpService('web', port));
        const refused = await stopService(deviceHome, 'web');
        expect(refused.state).toBe('blocked');
        expect(squatter.exitCode).toBeNull();

        const forced = await stopService(deviceHome, 'web', { force: true });
        expect(forced.state).toBe('stopped');
        await expect.poll(() => portListening(port, '127.0.0.1', 300), { timeout: 5_000 }).toBe(false);
    }, 20_000);
});

describe('S6 autoStart', () => {
    it('只拉 autoStart=true 的', async () => {
        const port = 41_500 + Math.floor(Math.random() * 400);
        await writeServiceDecl(deviceHome, httpService('on', port));
        await writeServiceDecl(deviceHome, { ...httpService('off', port + 1), autoStart: false });
        const started = await autoStartServices(deviceHome);
        cleanups.push(() => stopService(deviceHome, 'on', { force: true }).then(() => undefined));
        expect(started.map((s) => s.name)).toEqual(['on']);
        expect(await readServiceDecl(deviceHome, 'off')).not.toBeNull();
        expect(await portListening(port + 1, '127.0.0.1', 300)).toBe(false);
    }, 30_000);

    it('起不来时把退出的原因留下（failed + 日志尾）', async () => {
        await writeServiceDecl(
            deviceHome,
            decl({
                name: 'boom',
                args: ['-e', "console.error('boom: no such config');process.exit(3)"],
                startTimeoutMs: 3_000,
            }),
        );
        const status = await startService(deviceHome, 'boom');
        expect(status.state).toBe('failed');
        expect(status.message).toContain('进程退出');
        expect(status.message).toContain('boom: no such config');
        // 留档能读回来（进程没了的第二天再查，仍知道为什么）
        expect((await serviceStatus(deviceHome, 'boom'))?.state).toBe('failed');
    }, 20_000);

    it('登记文件写坏 = 当作没有，不影响别的服务', async () => {
        await writeFileSync(join(deviceHome, 'garbage'), 'x'); // 不是目录也不报错
        await writeServiceDecl(deviceHome, httpService('ok1', 42_000));
        const decls = await listServices(deviceHome);
        expect(decls.map((s) => s.name)).toEqual(['ok1']);
        void writeFileSync;
    });
});

describe('S7 服务自带的 DSN（Bugsink）', () => {
    /** monitor-config 只读 deviceHome / env / launch —— 手搓这三个字段就够，别把整个 config 拖进测试 */
    const fakeConfig = (): Parameters<typeof resolveMonitorConfig>[1] =>
        ({ deviceHome, env: 'development', launch: 'lab' }) as unknown as Parameters<typeof resolveMonitorConfig>[1];

    it('服务没跑 → 不给 DSN（不假装能上报）', async () => {
        const port = 42_500 + Math.floor(Math.random() * 300);
        await writeServiceDecl(deviceHome, { ...httpService('bugsink', port), dsn: 'http://k@127.0.0.1:1/1' });
        expect(await runningServiceDsn(deviceHome, 'bugsink')).toBeNull();
        expect(await resolveMonitorConfig({} as NodeJS.ProcessEnv, fakeConfig())).toBeNull();
    }, 20_000);

    it('服务在跑 → DSN 取登记里那份，environment / release 按实例算', async () => {
        const port = 42_800 + Math.floor(Math.random() * 100);
        await writeServiceDecl(deviceHome, { ...httpService('bugsink', port), dsn: 'http://key@127.0.0.1:8765/1' });
        await startService(deviceHome, 'bugsink');
        cleanups.push(() => stopService(deviceHome, 'bugsink', { force: true }).then(() => undefined));

        expect(await runningServiceDsn(deviceHome, 'bugsink')).toBe('http://key@127.0.0.1:8765/1');
        expect(await resolveMonitorConfig({} as NodeJS.ProcessEnv, fakeConfig())).toMatchObject({
            dsn: 'http://key@127.0.0.1:8765/1',
            environment: 'development',
            release: 'lab',
        });
    }, 20_000);

    it('显式 DIY_SENTRY_DSN 永远优先（换后端 / 指真 Sentry 时不被受管服务绑死）', async () => {
        const port = 42_900 + Math.floor(Math.random() * 90);
        await writeServiceDecl(deviceHome, { ...httpService('bugsink', port), dsn: 'http://managed@127.0.0.1:8765/1' });
        await startService(deviceHome, 'bugsink');
        cleanups.push(() => stopService(deviceHome, 'bugsink', { force: true }).then(() => undefined));
        const resolved = await resolveMonitorConfig(
            { DIY_SENTRY_DSN: 'https://explicit@sentry.example/9', DIY_RELEASE: 'v9' } as NodeJS.ProcessEnv,
            fakeConfig(),
        );
        expect(resolved).toEqual({
            dsn: 'https://explicit@sentry.example/9',
            environment: 'development',
            release: 'v9',
        });
    }, 20_000);
});

describe('S8 命令写错不能把调用方带崩', () => {
    it('登记的 command 不存在 → failed 且 message 说清是哪个命令（不是未捕获异常）', async () => {
        await writeServiceDecl(deviceHome, {
            ...decl({ name: 'ghost', startTimeoutMs: 3_000 }),
            command: join(deviceHome, 'nope', 'bin', 'missing'),
        });
        const status = await startService(deviceHome, 'ghost');
        expect(status.state).toBe('failed');
        expect(status.message).toContain('命令起不来');
        expect(status.message).toContain('missing');
    }, 15_000);
});

describe('S9 自愈：崩了看得见、能重起、不为难人', () => {
    /** 巡检实例（interval 设很大：测试里只手调 tick，别让定时器掺进来） */
    const supervisorOf = (opts: { maxRestarts?: number; backoffMs?: number[] } = {}) => {
        const events: string[] = [];
        const sup = superviseServices({
            deviceHome,
            intervalMs: 3_600_000,
            backoffMs: opts.backoffMs ?? [0],
            ...(opts.maxRestarts === undefined ? {} : { maxRestarts: opts.maxRestarts }),
            onEvent: (line) => events.push(line),
        });
        cleanups.push(async () => sup.stop());
        return { sup, events };
    };

    it('进程被杀（非人为停）→ 下一轮巡检把它拉回来', async () => {
        const port = 43_100 + Math.floor(Math.random() * 200);
        await writeServiceDecl(deviceHome, httpService('keeper', port));
        const first = await startService(deviceHome, 'keeper');
        cleanups.push(() => stopService(deviceHome, 'keeper', { force: true }).then(() => undefined));
        expect(first.state).toBe('running');

        process.kill(first.pid as number, 'SIGKILL');
        await expect.poll(() => portListening(port, '127.0.0.1', 300), { timeout: 5_000 }).toBe(false);

        const { sup, events } = supervisorOf();
        const [status] = await sup.tick();
        expect(status?.state).toBe('running');
        expect(status?.pid).not.toBe(first.pid);
        expect(events.join(' | ')).toContain('自愈重起');
    }, 30_000);

    it('人停的（留档 stopped）→ 巡检永远不复活它', async () => {
        const port = 43_300 + Math.floor(Math.random() * 200);
        await writeServiceDecl(deviceHome, httpService('manual', port));
        const started = await startService(deviceHome, 'manual');
        expect(started.state).toBe('running');
        await stopService(deviceHome, 'manual');

        const { sup, events } = supervisorOf();
        const statuses = await sup.tick();
        expect(statuses.find((x) => x.name === 'manual')?.state).toBe('stopped');
        expect(await portListening(port, '127.0.0.1', 300)).toBe(false);
        expect(events).toEqual([]);
    }, 30_000);

    it('连续崩到上限 → 停手，留一条说清「已停止自愈」的 failed', async () => {
        await writeServiceDecl(
            deviceHome,
            decl({
                name: 'boom2',
                args: ['-e', "console.error('boom2: dead');process.exit(4)"],
                startTimeoutMs: 3_000,
            }),
        );
        const { sup, events } = supervisorOf({ maxRestarts: 2, backoffMs: [0, 0, 0] });

        await sup.tick(); // 第 1 次重起（这次也失败）
        await sup.tick(); // 第 2 次
        await sup.tick(); // 到上限 → 停手
        const status = await serviceStatus(deviceHome, 'boom2');
        expect(status?.state).toBe('failed');
        expect(status?.message).toContain('已停止自愈');
        // 同一件事不刷屏：报一次就够
        expect(events.filter((x) => x.includes('已停止自愈')).length).toBe(1);
    }, 40_000);

    it('到上限之后继续巡检：消息不再套娃、不再重复报', async () => {
        await writeServiceDecl(
            deviceHome,
            decl({
                name: 'boom3',
                args: ['-e', "console.error('boom3: dead');process.exit(4)"],
                startTimeoutMs: 3_000,
            }),
        );
        const { sup, events } = supervisorOf({ maxRestarts: 1, backoffMs: [0] });

        await sup.tick(); // 第 1 次重起（这次也失败）
        await sup.tick(); // 到上限 → 停手
        const first = await serviceStatus(deviceHome, 'boom3');
        expect(first?.message).toContain('已停止自愈');
        const firstLen = first?.message?.length ?? 0;
        // 之后巡检还会每 5s 跑一遍：消息必须**一模一样**，不能把上一次的结论再包一层
        for (let i = 0; i < 5; i += 1) await sup.tick();
        const later = await serviceStatus(deviceHome, 'boom3');
        expect(later?.message).toBe(first?.message);
        expect(later?.message?.length).toBe(firstLen);
        expect((later?.message ?? '').split('已停止自愈').length - 1).toBe(1);
        expect(events.filter((x) => x.includes('已停止自愈')).length).toBe(1);
    }, 40_000);

    it('留档里已经是旧版套娃的结论 → 拆干净，用最里面的真实原因重写一条', async () => {
        await writeServiceDecl(
            deviceHome,
            decl({
                name: 'boom4',
                args: ['-e', "console.error('boom4: dead');process.exit(4)"],
                startTimeoutMs: 3_000,
            }),
        );
        const reason = '命令起不来：缺 python';
        const single = `受管服务 boom4 连续崩溃 0 次，已停止自愈（最后一次：${reason}）`;
        const nested = `受管服务 boom4 连续崩溃 0 次，已停止自愈（最后一次：${single}）`;
        const stateFile = join(runDir(deviceHome, 'boom4'), 'state.json');
        mkdirSync(runDir(deviceHome, 'boom4'), { recursive: true });
        writeFileSync(stateFile, JSON.stringify({ state: 'failed', message: nested, since: new Date().toISOString() }));

        // maxRestarts=0：一上来就是「已到上限」那一支（不用真把进程崩三次）
        const { sup, events } = supervisorOf({ maxRestarts: 0 });
        await sup.tick();
        // tick 返回的是本轮开始时的快照；写回之后要重新查
        const status = await serviceStatus(deviceHome, 'boom4');
        expect(status?.message).toBe(single);
        expect((status?.message ?? '').split('已停止自愈').length - 1).toBe(1);
        await sup.tick();
        expect(events.filter((x) => x.includes('已停止自愈')).length).toBe(1);
    }, 20_000);

    it('端口被别人占着 → 不重起（起了也起不来），只报一次', async () => {
        const port = 43_600 + Math.floor(Math.random() * 200);
        const squatter = (await import('node:child_process')).spawn(process.execPath, ['-e', squatterScript], {
            env: { ...process.env, PORT: String(port) },
            stdio: 'ignore',
        });
        cleanups.push(async () => {
            squatter.kill('SIGKILL');
        });
        await expect.poll(() => portListening(port, '127.0.0.1', 300), { timeout: 5_000 }).toBe(true);

        await writeServiceDecl(deviceHome, httpService('taken', port));
        const { sup, events } = supervisorOf();
        const [status] = await sup.tick();
        expect(status?.state).toBe('blocked');
        expect(status?.message).toContain(String(squatter.pid));

        await sup.tick();
        expect(events.filter((x) => x.includes('taken')).length).toBe(1);
    }, 30_000);

    it('起了一半卡住（进程在、端口不听）超过宽限 → 当崩了处理', async () => {
        const port = 43_900 + Math.floor(Math.random() * 90);
        // 进程活着但**从不监听**这个端口：state 会一直是 starting
        await writeServiceDecl(
            deviceHome,
            decl({ name: 'stuck', port, args: ['-e', 'setInterval(()=>{},1000)'], startTimeoutMs: 1 }),
        );
        const stuck = await startService(deviceHome, 'stuck', { waitMs: 50 });
        // 兜底按 pid 收：这个桩不监听端口，stopService 只剩 pid 记账一条路；
        // 记账一旦被自愈重起覆盖，就再也找不到它了（真机 8 天漏 28 个就是这么来的）
        const stuckPid = stuck.pid;
        cleanups.push(async () => {
            await stopService(deviceHome, 'stuck', { force: true }).catch(() => undefined);
            if (stuckPid !== null) {
                try {
                    process.kill(-stuckPid, 'SIGKILL');
                } catch {
                    /* 已经没了 */
                }
            }
        });
        expect(stuck.state).toBe('starting');

        const { sup, events } = supervisorOf();
        await new Promise((r) => setTimeout(r, 60)); // 超过 2×startTimeoutMs(=2ms) 的宽限
        await sup.tick();
        expect(events.join(' | ')).toContain('stuck');
    }, 30_000);

    // 2026-12-12 真机踩到的坑：自愈重起不传 restart ⇒ 新实例把 pid 记账覆盖掉，
    // 旧进程永久失联（detached + unref 让它活到重启机器）。下面这条就是那条判据。
    it('自愈重起必须把旧进程收走（没收走就是失联孤儿）', async () => {
        const port = 43_800 + Math.floor(Math.random() * 90);
        await writeServiceDecl(
            deviceHome,
            decl({ name: 'leaky', port, args: ['-e', 'setInterval(()=>{},1000)'], startTimeoutMs: 1 }),
        );
        const first = await startService(deviceHome, 'leaky', { waitMs: 50 });
        const oldPid = first.pid;
        expect(oldPid).not.toBeNull();
        cleanups.push(async () => {
            await stopService(deviceHome, 'leaky', { force: true }).catch(() => undefined);
            if (oldPid !== null) {
                try {
                    process.kill(-oldPid, 'SIGKILL');
                } catch {
                    /* 已经没了 */
                }
            }
        });
        expect(killZero(oldPid ?? -1)).toBe(true);

        const { sup } = supervisorOf();
        await new Promise((r) => setTimeout(r, 60)); // 过宽限期
        await sup.tick(); // 自愈：重起

        // 关键：旧的那个必须已经死了
        await expect.poll(() => killZero(oldPid ?? -1), { timeout: 5_000 }).toBe(false);
        const after = await serviceStatus(deviceHome, 'leaky');
        expect(after?.pid).not.toBe(oldPid);
    }, 30_000);
});

describe('S7 改开关不许弄丢登记里的其它字段（2026-12-12 的 bug）', () => {
    it('autoStart 写回后：url / usage / dsn 还在，`${DIY2_DEVICE_HOME}` 没被展开', async () => {
        const dir = join(deviceHome, 'services', 'web');
        const { mkdirSync } = await import('node:fs');
        mkdirSync(dir, { recursive: true });
        const file = join(dir, 'service.json');
        // 人手写的登记：带占位、带 url/usage/dsn、还带一个我们不认识的键
        writeFileSync(
            file,
            JSON.stringify(
                {
                    desc: '登记原文',
                    command: '${DIY2_DEVICE_HOME}/bin/run',
                    args: ['--data', '${DIY2_DEVICE_HOME}/data'],
                    cwd: '${DIY2_DEVICE_HOME}',
                    port: 41_800,
                    path: '/',
                    autoStart: true,
                    url: 'http://127.0.0.1:41800/',
                    usage: '打开地址看结果',
                    dsn: 'http://k@127.0.0.1:41800/1',
                    customField: '别人的扩展字段',
                },
                null,
                4,
            ),
            'utf8',
        );

        await updateServiceConfig(deviceHome, 'web', { autoStart: false });

        const text = readFileSync(file, 'utf8');
        const back = JSON.parse(text) as Record<string, unknown>;
        expect(back['autoStart']).toBe(false);
        // 这三项是上一版会被整段抹掉的
        expect(back['url']).toBe('http://127.0.0.1:41800/');
        expect(back['usage']).toBe('打开地址看结果');
        expect(back['dsn']).toBe('http://k@127.0.0.1:41800/1');
        // 占位符必须还是原文（解析时展开、写回就烧硬了）
        expect(text).toContain('${DIY2_DEVICE_HOME}');
        // 不认识的字段也不动
        expect(back['customField']).toBe('别人的扩展字段');
    });

    it('改一个不存在的服务：报错说清是哪个文件', async () => {
        await expect(updateServiceConfig(deviceHome, 'nope', { autoStart: false })).rejects.toThrow(/读不了登记/);
    });
});

describe('S8 重起不许顺手杀别人的进程', () => {
    it('端口被别人占着时重启直接拒绝，那个进程还活着', async () => {
        const port = 42_000 + Math.floor(Math.random() * 500);
        const squatter = (await import('node:child_process')).spawn(process.execPath, ['-e', squatterScript], {
            env: { ...process.env, PORT: String(port) },
            stdio: 'ignore',
        });
        cleanups.push(async () => {
            squatter.kill('SIGKILL');
        });
        await expect.poll(() => portListening(port, '127.0.0.1', 300), { timeout: 5_000 }).toBe(true);

        // 登记指向一个「起了就退」的命令 + 探活必然失败 ⇒ 状态是 blocked / 认领不来
        await writeServiceDecl(deviceHome, {
            ...httpService('web', port),
            path: '/nope',
            args: ['-e', 'process.exit(1)'],
        });
        await startService(deviceHome, 'web', { waitMs: 1_000 }).catch(() => undefined);

        await expect(restartService(deviceHome, 'web')).rejects.toThrow(/端口|别人的进程/);
        // 关键：那个「不是我们的」进程没有被杀掉
        expect(await portListening(port, '127.0.0.1', 300)).toBe(true);
    }, 25_000);
});

describe('S9 强制重起（界面「强制重起」与 CLI --force 同一套）', () => {
    it('force:true 时把端口上的外人杀掉并起自家服务；force 缺省仍拒绝', async () => {
        const port = 42_500 + Math.floor(Math.random() * 400);
        const squatter = (await import('node:child_process')).spawn(process.execPath, ['-e', squatterScript], {
            env: { ...process.env, PORT: String(port) },
            stdio: 'ignore',
        });
        cleanups.push(async () => {
            squatter.kill('SIGKILL');
        });
        await expect.poll(() => portListening(port, '127.0.0.1', 300), { timeout: 5_000 }).toBe(true);

        // 登记指向真正的 http 服务；端口先被外人占着
        await writeServiceDecl(deviceHome, { ...httpService('web', port), path: '/' });

        // 不给 force：拒绝，并且外人还活着
        await expect(restartService(deviceHome, 'web')).rejects.toThrow(/力|--force/);
        expect(await portListening(port, '127.0.0.1', 300)).toBe(true);

        // 给 force：外人被杀、自家服务起来、状态 running 且 owned
        const status = await restartService(deviceHome, 'web', { force: true });
        cleanups.push(() => stopService(deviceHome, 'web', { force: true }).then(() => undefined));
        expect(status.state).toBe('running');
        expect(status.owned).toBe(true);
        expect(status.pid).not.toBe(squatter.pid);
        // 那个外人进程确实没了
        await expect.poll(() => portListening(port, '127.0.0.1', 300), { timeout: 5_000 }).toBe(true);
        expect(killZero(squatter.pid ?? -1)).toBe(false);
    }, 30_000);
});
