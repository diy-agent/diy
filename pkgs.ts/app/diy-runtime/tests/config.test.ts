// 配置裁决的单测：数据根 / 端口 / 生产根判据 —— 这三条都是「错了不会报错，
// 只会静默用错数据」的类型，所以纯函数边界都钉住。
//
// 2026-11 改：`resolveConfig` 不再读 `DIY_*` 环境变量，输入只有 `mode` + `overrides`。
// 于是这里有一条**回归测试**：设了 `DIY_HOME` / `DIY_PORT` / `DIY_VARIANT` 也不影响结果
// —— 那是这次重构要消掉的东西（外层 shell 漏出来的变量曾经把 lab 写到生产数据根）。

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { DEFAULT_COMPACT_SETTINGS } from '@diy-agent/compaction';

import {
    PROD_DEFAULT_PORT,
    buildRootOf,
    defaultLaunch,
    describeConfig,
    isProdHome,
    readPortFile,
    resolveConfig,
    resolveHome,
    resolvePort,
    resolveResume,
    serverEntryOf,
    webDirOf,
    writePortFile,
} from '../src/config';

const dirs: string[] = [];
function tmp(): string {
    const dir = mkdtempSync(join(tmpdir(), 'diy-config-'));
    dirs.push(dir);
    return dir;
}
afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** 与 config.ts 同一口径：真实家目录（不读 $HOME）+ `.diy` */
function prodHome(): string {
    return join(userInfo().homedir, '.diy');
}

const APP_ROOT = join(import.meta.dirname, '..');

describe('defaultLaunch', () => {
    it('生产 prod、测试 test、其余 lab（staging 显式给）', () => {
        expect(defaultLaunch('production')).toBe('prod');
        expect(defaultLaunch('development')).toBe('lab');
        expect(defaultLaunch('test')).toBe('test');
    });
});

describe('isProdHome', () => {
    it('新生产根 + 三个历史生产根都算（~/.diy / ~/.diy/diy / ~/.diy2 / ~/.diy2/diy）', () => {
        expect(isProdHome(prodHome())).toBe(true);
        expect(isProdHome(join(userInfo().homedir, '.diy2'))).toBe(true);
        expect(isProdHome(join(userInfo().homedir, '.diy', 'diy'))).toBe(true);
        expect(isProdHome(join(userInfo().homedir, '.diy2', 'diy'))).toBe(true);
        expect(isProdHome('/tmp/whatever')).toBe(false);
    });
});

describe('resolvePort', () => {
    it('优先级：cli > 记录（非生产） > 缺省', () => {
        expect(resolvePort({ mode: 'development', cliPort: 6000, recordedPort: 6002 }).source).toBe('cli');
        expect(resolvePort({ mode: 'development', recordedPort: 6002 }).source).toBe('recorded');
        expect(resolvePort({ mode: 'development' }).source).toBe('default');
    });

    it('缺省：生产 5192，其余 0（内核分配）', () => {
        expect(resolvePort({ mode: 'production' })).toEqual({ port: PROD_DEFAULT_PORT, source: 'default' });
        expect(resolvePort({ mode: 'development' })).toEqual({ port: 0, source: 'default' });
        expect(resolvePort({ mode: 'test' })).toEqual({ port: 0, source: 'default' });
    });

    it('非生产不沿用记录里的 5192（那是生产门牌），其它记录照吃不误', () => {
        expect(resolvePort({ mode: 'development', recordedPort: PROD_DEFAULT_PORT }).port).toBe(0);
        expect(resolvePort({ mode: 'development', recordedPort: 5300 })).toEqual({ port: 5300, source: 'recorded' });
    });

    it('生产不沿用记录（门牌固定），但记录仍能当探活候选（见 index.ts）', () => {
        expect(resolvePort({ mode: 'production', recordedPort: 5300 }).port).toBe(PROD_DEFAULT_PORT);
    });

    it('--port 0 是显式表达「内核分配」，不能被缺省吃掉', () => {
        expect(resolvePort({ mode: 'production', cliPort: 0 })).toEqual({ port: 0, source: 'cli' });
    });
});

describe('resolveHome', () => {
    it('生产缺省 ~/.diy；非生产**没给就报错**（不再按 launch 推导）', () => {
        expect(resolveHome({ mode: 'production' }).home).toBe(prodHome());
        expect(() => resolveHome({ mode: 'development' })).toThrow(/必须显式给数据根/);
        expect(() => resolveHome({ mode: 'test' })).toThrow(/必须显式给数据根/);
    });

    it('非生产拿到生产根 → 抛错（不静默回落，写脏真库是更坏的结局）', () => {
        expect(() => resolveHome({ mode: 'development', explicit: prodHome() })).toThrow(
            /拒绝非生产入口使用生产数据根/,
        );
    });

    it('显式 --allow-prod-home 才放行', () => {
        expect(resolveHome({ mode: 'development', explicit: prodHome(), allowProdHome: true }).home).toBe(prodHome());
    });

    it('生产拿生产根是正常语义（不拒）', () => {
        expect(resolveHome({ mode: 'production', explicit: prodHome() }).home).toBe(prodHome());
    });

    it('任意显式目录照用（沙箱 / 临时目录）', () => {
        const dir = tmp();
        expect(resolveHome({ mode: 'development', explicit: dir }).home).toBe(dir);
    });
});

describe('resolveResume（启动续跑缺省）', () => {
    const sandbox = () => tmp();

    it('缺省一律 off —— 真生产根也不例外（2026-12-16 用户裁：禁止自动启动会话）', () => {
        expect(resolveResume({ mode: 'production', home: prodHome() })).toBe('off');
        expect(resolveResume({ mode: 'development', home: sandbox() })).toBe('off');
        expect(resolveResume({ mode: 'test', home: sandbox() })).toBe('off');
        expect(resolveResume({ mode: 'production', home: sandbox() })).toBe('off');
        expect(resolveResume({ mode: 'development', home: prodHome() })).toBe('off');
    });

    it('只有显式 --resume auto 才自动；显式 off 仍 off', () => {
        expect(resolveResume({ mode: 'production', home: prodHome(), explicit: 'auto' })).toBe('auto');
        expect(resolveResume({ mode: 'development', home: sandbox(), explicit: 'auto' })).toBe('auto');
        expect(resolveResume({ mode: 'production', home: prodHome(), explicit: 'off' })).toBe('off');
    });

    it('resolveConfig 把它接到 resume 字段上（缺省 off）', async () => {
        const dir = tmp();
        const config = await resolveConfig({ mode: 'development', overrides: { home: dir } });
        expect(config.resume).toBe('off');
        const forced = await resolveConfig({ mode: 'development', overrides: { home: dir, resume: 'auto' } });
        expect(forced.resume).toBe('auto');
    });
});

describe('产物目录（固定 build/prod，不跟 launch 走）', () => {
    it('buildRoot / webDir / serverEntry', () => {
        expect(buildRootOf('/w/apps/diy')).toBe(join('/w/apps/diy', 'build', 'prod'));
        expect(webDirOf('/w/apps/diy')).toBe(join('/w/apps/diy', 'build', 'prod', 'web'));
        expect(serverEntryOf('/w/apps/diy')).toBe(join('/w/apps/diy', 'build', 'prod', 'server', 'index.mjs'));
    });
});

describe('app.port 记录', () => {
    it('写 → 读；坏内容 / 非法端口 → null', async () => {
        const dir = tmp();
        const file = join(dir, 'app.port');
        expect(await readPortFile(file)).toBeNull();
        await writePortFile(file, 5301);
        expect(await readPortFile(file)).toBe(5301);

        writeFileSync(file, 'abc');
        expect(await readPortFile(file)).toBeNull();
        writeFileSync(file, '99999');
        expect(await readPortFile(file)).toBeNull();
    });

    it('resolveConfig：非生产有记录就吃，并把记录单独暴露给探活', async () => {
        const home = tmp();
        await writePortFile(join(home, 'app.port'), 5306);

        const config = await resolveConfig({ moduleDir: APP_ROOT, mode: 'development', overrides: { home } });
        expect(config.port).toBe(5306);
        expect(config.portSource).toBe('recorded');
        expect(config.recordedPort).toBe(5306);
        expect(config.portFile).toBe(join(home, 'app.port'));
    });
});

describe('resolveConfig', () => {
    it('dev：环境 / 入口名 / 数据根 / 端口来源都从参数来', async () => {
        const home = tmp();
        const config = await resolveConfig({ moduleDir: APP_ROOT, mode: 'development', overrides: { home } });
        expect(config.env).toBe('development');
        expect(config.launch).toBe('lab');
        expect(config.home).toBe(home);
        expect(config.dbPath).toBe(join(home, 'diy.db'));
        expect(config.port).toBe(0);
        expect(config.portSource).toBe('default');
        expect(config.app).toBe('diy');
        expect(describeConfig(config)).toContain(home);
        expect(describeConfig(config)).toContain('/lab ');
    });

    it('生产入口 + 非生产数据根：自报按数据根说「开发」，标签只按 mode（要 lab 得显式 --launch）', async () => {
        const home = join(tmp(), 'staging');
        const config = await resolveConfig({ moduleDir: APP_ROOT, mode: 'production', overrides: { home } });
        const line = describeConfig(config);
        expect(line).not.toContain('生产');
        expect(line).toContain(home);
        /*
         * 2026-12-13 用户裁：「删掉拿数据根目录名当 launch 那段（减少一个判断）」。
         * 代价已知：不传 `--launch` 时这里就是 `prod`（启动行会写「开发/prod」）；
         * `sha.sh` 调 CLI 一律带 `--launch`，主路径碰不到。
         */
        expect(config.launch).toBe('prod');
        const withLaunch = await resolveConfig({
            moduleDir: APP_ROOT,
            mode: 'production',
            overrides: { home, launch: 'staging' },
        });
        expect(withLaunch.launch).toBe('staging');
    });

    it('**不读** DIY_* 环境变量（回归：外层 shell 漏出来的变量不许改配置）', async () => {
        const home = tmp();
        // 这个 home 里摆一条**记录端口 5402**：它既不同于 DIY_PORT 的值、也不是生产门牌 5192，
        // 所以正确结果是走 recorded。断言端口来源而不是「端口不等于 5399」—— 记录里恰好写着
        // 5399 本来就是合法的 recorded，光比数值分不清「记录」与「被 env 吃掉」。
        writeFileSync(join(home, 'app.port'), '5402\n');
        const polluted = { DIY_HOME: home, DIY_PORT: '5399', DIY_VARIANT: 'staging', DIY_ENV: 'production' };
        const saved: Record<string, string | undefined> = {};
        for (const [key, value] of Object.entries(polluted)) {
            saved[key] = process.env[key];
            process.env[key] = value;
        }
        try {
            const config = await resolveConfig({
                moduleDir: APP_ROOT,
                mode: 'development',
                overrides: { launch: 'lab', home },
            });
            expect(config.home).toBe(home);
            // 记录端口沿用（非生产），且来源是 recorded —— 被 DIY_PORT 吃掉才会变成 5399。
            expect(config.port).toBe(5402);
            expect(config.portSource).toBe('recorded');
            expect(config.env).toBe('development');
        } finally {
            for (const [key, value] of Object.entries(saved)) {
                if (value === undefined) delete process.env[key];
                else process.env[key] = value;
            }
        }
    });

    it('命令行端口优先级最高（--port 0 也能显式表达内核分配）', async () => {
        const home = tmp();
        const config = await resolveConfig({
            moduleDir: APP_ROOT,
            mode: 'development',
            overrides: { home, port: 5302 },
        });
        expect(config.port).toBe(5302);
        expect(config.portSource).toBe('cli');
    });

    it('被拒的生产根直接抛错（入口负责报出来，不静默回落）', async () => {
        await expect(
            resolveConfig({
                moduleDir: APP_ROOT,
                mode: 'development',
                overrides: { home: prodHome() },
            }),
        ).rejects.toThrow(/拒绝非生产入口使用生产数据根/);
    });

    it('webDir：产物在就有，不在就 undefined；--web-dir 优先', async () => {
        const appRoot = tmp();
        // 造一个最小的包目录（findAppRoot 认 package.json 的 name）
        writeFileSync(join(appRoot, 'package.json'), JSON.stringify({ name: '@diy-agent/app-diy' }));
        const home = tmp();
        expect(
            (await resolveConfig({ moduleDir: appRoot, mode: 'development', overrides: { home } })).webDir,
        ).toBeUndefined();

        mkdirSync(join(appRoot, 'build', 'prod', 'web'), { recursive: true });
        expect((await resolveConfig({ moduleDir: appRoot, mode: 'development', overrides: { home } })).webDir).toBe(
            join(appRoot, 'build', 'prod', 'web'),
        );
        expect(
            (
                await resolveConfig({
                    moduleDir: appRoot,
                    mode: 'development',
                    overrides: { home, webDir: join(appRoot, 'elsewhere') },
                })
            ).webDir,
        ).toBe(join(appRoot, 'elsewhere'));
    });

    it('appRoot 找得到（从 tests/ 向上）、obj 里有 repoRoot', async () => {
        // 必须显式给临时 home：测试里 resolveConfig 绝不允许落到生产数据根
        const config = await resolveConfig({ moduleDir: APP_ROOT, mode: 'production', overrides: { home: tmp() } });
        expect(config.appRoot.endsWith(join('apps', 'diy'))).toBe(true);
        expect(config.buildRoot).toBe(join(config.appRoot, 'build', 'prod'));
    });

    it('护栏：测试进程里 resolveConfig 落到生产数据根 ⇒ 直接抛（防误迁生产配置）', async () => {
        await expect(resolveConfig({ moduleDir: APP_ROOT, mode: 'production' })).rejects.toThrow(/生产数据根/);
    });

    it('tools 来自参数；压缩预算不再是参数（全局常量）', async () => {
        const config = await resolveConfig({
            moduleDir: APP_ROOT,
            mode: 'development',
            overrides: { home: tmp(), tools: 'files' },
        });
        expect(config.tools).toBe('files');
        expect(config.compact).toEqual(DEFAULT_COMPACT_SETTINGS);
    });

    it('compact.yaml：<home>/bot/compact/compact.yaml 读进 config.compact（字段同 CompactSettings）', async () => {
        const home = tmp();
        mkdirSync(join(home, 'bot', 'compact'), { recursive: true });
        writeFileSync(
            join(home, 'bot', 'compact', 'compact.yaml'),
            'ceilingRatio: 0.8\nfoldToRatio: 0.4\nkeepTurns: 2\n',
            'utf8',
        );
        const config = await resolveConfig({ moduleDir: APP_ROOT, mode: 'development', overrides: { home } });
        expect(config.compact).toEqual({ ...DEFAULT_COMPACT_SETTINGS, ceilingRatio: 0.8, foldToRatio: 0.4, keepTurns: 2 });
    });

    it('旧 <home>/compact.json 兼容读一次（keepTurns 读入；triggerTokens 已删被忽略）；keepTurns 非法回缺省 0', async () => {
        const home = tmp();
        writeFileSync(join(home, 'compact.json'), JSON.stringify({ triggerTokens: 700000, keepTurns: 2 }), 'utf8');
        const config = await resolveConfig({ moduleDir: APP_ROOT, mode: 'development', overrides: { home } });
        expect(config.compact.keepTurns).toBe(2);
        expect(config.compact.ceilingRatio).toBe(0.9);
        expect((config.compact as unknown as Record<string, unknown>)['triggerTokens']).toBeUndefined();

        const bad = tmp();
        writeFileSync(join(bad, 'compact.json'), JSON.stringify({ keepTurns: -1 }), 'utf8');
        const fallback = await resolveConfig({ moduleDir: APP_ROOT, mode: 'development', overrides: { home: bad } });
        expect(fallback.compact).toEqual(DEFAULT_COMPACT_SETTINGS);
    });

    it('新 yaml 优先于旧 compact.json；比例不合法（foldToRatio ≥ ceilingRatio）回缺省 0.90 / 0.16', async () => {
        const home = tmp();
        writeFileSync(join(home, 'compact.json'), JSON.stringify({ keepTurns: 3 }), 'utf8');
        mkdirSync(join(home, 'bot', 'compact'), { recursive: true });
        writeFileSync(
            join(home, 'bot', 'compact', 'compact.yaml'),
            'keepTurns: 1\nceilingRatio: 0.7\nfoldToRatio: 0.9\n',
            'utf8',
        );
        const config = await resolveConfig({ moduleDir: APP_ROOT, mode: 'development', overrides: { home } });
        expect(config.compact.keepTurns).toBe(1);
        expect(config.compact.ceilingRatio).toBe(0.9);
        expect(config.compact.foldToRatio).toBe(0.16);
    });

    it('cache.json 的 fallbackTtlMs 读进 config.cache（默认 24h）；非法 / 越界回落 24h', async () => {
        const home = tmp();
        const base = await resolveConfig({ moduleDir: APP_ROOT, mode: 'development', overrides: { home } });
        expect(base.cache).toEqual({ fallbackTtlMs: 24 * 60 * 60_000 });

        writeFileSync(join(home, 'cache.json'), JSON.stringify({ fallbackTtlMs: 2 * 60 * 60_000 }), 'utf8');
        const custom = await resolveConfig({ moduleDir: APP_ROOT, mode: 'development', overrides: { home } });
        expect(custom.cache).toEqual({ fallbackTtlMs: 2 * 60 * 60_000 });

        for (const bad of [-1, 0, 'x', 8 * 24 * 60 * 60_000, null]) {
            writeFileSync(join(home, 'cache.json'), JSON.stringify({ fallbackTtlMs: bad }), 'utf8');
            const fallback = await resolveConfig({ moduleDir: APP_ROOT, mode: 'development', overrides: { home } });
            expect(fallback.cache).toEqual({ fallbackTtlMs: 24 * 60 * 60_000 });
        }
    });

    it('retention.json 读进 config.retention（#15 策略可配）；非法值回缺省', async () => {
        const home = tmp();
        writeFileSync(
            join(home, 'retention.json'),
            JSON.stringify({ archiveIdleDays: 14, toolKeepDays: 60, sweepIntervalHours: 6 }),
            'utf8',
        );
        const config = await resolveConfig({ moduleDir: APP_ROOT, mode: 'development', overrides: { home } });
        expect(config.retention).toEqual({ archiveIdleDays: 14, toolKeepDays: 60, sweepIntervalHours: 6 });

        const bad = tmp();
        writeFileSync(
            join(bad, 'retention.json'),
            JSON.stringify({ archiveIdleDays: -1, toolKeepDays: 'x', sweepIntervalHours: 0 }),
            'utf8',
        );
        const fallback = await resolveConfig({ moduleDir: APP_ROOT, mode: 'development', overrides: { home: bad } });
        expect(fallback.retention).toEqual({ archiveIdleDays: 30, toolKeepDays: 30, sweepIntervalHours: 24 });
    });
});
