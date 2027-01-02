// src/cli/instance.ts —— 本机实例域（list / stop / port / home）+ `web`（进程生命周期）。
//
// 为什么从 `bin/diy` 搬到这里：CLI 命令树由 `@diy-agent/rpc/cli` 生成（mem 传输，进程内），
// 域定义与 handlers 都在 TS 里，才能被 `./sha.sh check` 与单测覆盖。
// bin/diy 现在只剩一件事：找到 CLI 产物、清掉继承来的 `DIY_*`、把 argv 原样交过去。
//
// 参数面：`--home` / `--port` / `--name` / `--launch` … 声明在 ./options（一份形状，三处消费：
// 这里、服务端入口、单测）。数据根 / 端口的**裁决**在 `server/config.ts` —— 这里只把
// argv 翻成 overrides 再问它，不自己算一遍。
//
// 判据与 `server/config.ts` / `server/registry.ts` / `server/probe.ts` 共用一份：
// 端口不承载身份（`app.port` 只是「上次用的端口」），存活 = `/api/info` 自报 home + pid。
//
// 依赖方向（避免成环）：本文件 → web.ts → {server/probe.ts, ./stop.ts}；
// web.ts **不** import 本文件（stopOne / probeMine 已经搬出去），所以顶层求值没有 TDZ。

import { z } from 'zod';
import { RpcSchema } from '@diy-agent/rpc';
import { localISOString } from '@diy-agent/time';

import {
    APP_ID,
    isProdHome,
    resolveConfig,
    resolveHome,
    samePath,
    type ConfigOverrides,
    type DiyConfig,
} from '@diy-agent/diy-runtime';
import { readAppRecords, registryDir, type InstanceRecord } from '@diy-agent/diy-runtime';
import { probeMine } from '@diy-agent/diy-runtime';
import { classifyHomeMigration, findHomeInstances, migrateHome, type DiscoverInstances } from '@diy-agent/diy-runtime';
import { configShape, toOverrides, type ConfigOptions } from '@diy-agent/diy-runtime';
import { webHandler, webProcedure } from './web';
import { stopOne } from './stop';
import { assertAgentProdLifecycleAllowed } from './prod-guard';

/** 一行实例（对外形状；`home` = 实例自报的数据根，不是本进程的） */
const InstanceRow = z.object({
    pid: z.number(),
    port: z.number().nullable(),
    home: z.string(),
    /** 老字段（= launch 的值）：外部脚本还在读它 */
    variant: z.string(),
    env: z.string(),
    launch: z.string().nullable(),
    name: z.string().nullable(),
    worktree: z.string().nullable(),
    startedAt: z.string(),
    updatedAt: z.string(),
});

function rowOf(rec: InstanceRecord): z.infer<typeof InstanceRow> {
    return {
        pid: rec.pid,
        port: rec.port,
        home: rec.diyHome,
        variant: rec.variant,
        env: rec.env,
        launch: rec.launch,
        name: rec.name,
        worktree: rec.worktree,
        startedAt: rec.startedAt,
        updatedAt: rec.updatedAt,
    };
}

export const instanceApi = RpcSchema.group({
    children: {
        instance: RpcSchema.group({
            desc: `本机 diy 实例（注册表 + 探活；端口不承载身份，判据是 /api/info 自报的 home）`,
            children: {
                list: RpcSchema.unary({
                    alias: 'ps',
                    desc: `列出本机在跑的 diy 实例（死进程顺手清掉）`,
                    input: {},
                    output: z.object({ instances: z.array(InstanceRow) }),
                }),
                stop: RpcSchema.unary({
                    desc: `停实例：缺省 = --home（**必传**，如 ~/.diy）；--all = 本机全部；--worktree <dir> = 那个 worktree 的全部
⚠️ **禁止 agent 自动重启 / 停止生产实例**（#119）：目标为生产根（~/.diy）时，从 diy 实例 / agent 工具里
长出来的命令带 \`DIY_AGENT_HOSTED\` 标记，会被直接拒绝——agent 只能起停 lab / test 数据根；生产重启 / 停止
留给用户手动（人在终端敲）。“换产物 / 改配置”= 重启生产，也是这同一条：请用户来。`,
                    input: {
                        ...configShape,
                        all: z.boolean().optional().cliOption({ desc: '停本机全部 diy 实例' }),
                        worktree: z
                            .string()
                            .optional()
                            .cliOption({ desc: '只停这个 worktree 起的实例（按记录里的 worktree 根精确匹配）' }),
                    },
                    output: z.object({ stopped: z.number(), instances: z.array(InstanceRow) }),
                }),
                port: RpcSchema.unary({
                    desc: `本数据根实例的实际端口（给脚本用；--home 必传；没有在跑的实例 → 退出码 1）`,
                    input: { ...configShape },
                    output: z.number(),
                }),
                home: RpcSchema.unary({
                    desc: `本数据根（给脚本用；--home 必传，裁决规则同 resolveHome）`,
                    input: { ...configShape },
                    output: z.string(),
                }),
                'migrate-home': RpcSchema.unary({
                    desc:
                        `数据根改名迁移：把旧 diy 数据根 ~/.diy2 搬回新数据根 ~/.diy
` +
                        `停本机全部实例后搬（同 stop --all）→ 旧 ~/.diy 整份改名 ~/.diy1.backup（不拷贝）→ 搬 ~/.diy2 → diy2.db 改名 diy.db。
` +
                        `旧家没库 = none（新家有旧残留时照常改名备份 = ready）；两家都有 diy.db = 报错不选（先挪走一份再跑）；--dry-run 只打印计划`,
                    input: {
                        'dry-run': z.boolean().optional().cliOption({ desc: '只检查与打印计划：不停实例、不动文件' }),
                    },
                    output: z.object({
                        status: z.enum(['none', 'ready', 'migrated']),
                        legacy: z.string(),
                        target: z.string(),
                        stopped: z.array(z.number()),
                        moved: z.array(z.string()),
                        backup: z.string().nullable(),
                    }),
                }),
                web: webProcedure,
            },
        }),
    },
});

/** handlers 的依赖（单测可换掉注册表目录 / 探活，不碰真实注册表与网络） */
export interface InstanceDeps {
    /** 用来向上找 appRoot（CLI 产物里传 `import.meta.dirname`） */
    readonly moduleDir?: string;
    readonly dir?: string;
    readonly probeMine?: (config: DiyConfig) => Promise<{ pid: number; port: number; home: string } | null>;
    /** 数据根迁移的判据 / 执行（单测可换成假路径，不碰真实 ~/.diy2） */
    readonly classifyHomeMigration?: typeof classifyHomeMigration;
    readonly migrateHome?: typeof migrateHome;
    /** 实时发现活实例（单测注入空实现，不扫真端口） */
    readonly discover?: DiscoverInstances;
}

/** argv 选项 → 配置（instance 命令都在发布形态里跑，环境固定 production） */
async function configOf(moduleDir: string, input: Partial<ConfigOptions>): Promise<DiyConfig> {
    const overrides: ConfigOverrides = toOverrides(input);
    return resolveConfig({ moduleDir, mode: 'production', overrides });
}

export function instanceHandlers(deps?: Partial<InstanceDeps>): {
    instance: {
        list: () => Promise<{ instances: ReturnType<typeof rowOf>[] }>;
        stop: (req: { input: { all?: boolean; worktree?: string } & Partial<ConfigOptions> }) => Promise<{
            stopped: number;
            instances: ReturnType<typeof rowOf>[];
        }>;
        port: (req: { input: Partial<ConfigOptions> }) => Promise<number>;
        home: (req: { input: Partial<ConfigOptions> }) => Promise<string>;
        'migrate-home': (req: { input: { 'dry-run'?: boolean } }) => Promise<{
            status: 'none' | 'ready' | 'migrated';
            legacy: string;
            target: string;
            stopped: number[];
            moved: string[];
            backup: string | null;
        }>;
        web: ReturnType<typeof webHandler>;
    };
} {
    const moduleDir = deps?.moduleDir ?? import.meta.dirname;
    const dir = deps?.dir ?? registryDir();
    const probeIt = deps?.probeMine ?? probeMine;
    const classifyMigrate = deps?.classifyHomeMigration ?? classifyHomeMigration;
    const runMigrate = deps?.migrateHome ?? migrateHome;
    const discover = deps?.discover ?? findHomeInstances;

    return {
        instance: {
            list: async () => ({ instances: (await readAppRecords(dir, APP_ID)).map(rowOf) }),
            stop: async ({ input }) => {
                // 缺省目标（既没 `--all` 也没 `--worktree`）才需要裁决 `--home`（现在必传）；
                // `--all` / `--worktree` 不需要数据根。先只裁决数据根 + 过 #119 守卫，
                // **在 resolveConfig（会跑模型配置自动迁移等写路径）之前**。
                const defaultTarget = input.all !== true && input.worktree === undefined;
                const home = defaultTarget
                    ? resolveHome({
                          mode: 'production',
                          explicit: input.home,
                          allowProdHome: input.allowProdHome,
                      }).home
                    : null;
                const records = (await readAppRecords(dir, APP_ID)).filter((rec) => {
                    if (input.all === true) return true;
                    if (input.worktree !== undefined) {
                        return rec.worktree !== null && samePath(rec.worktree, input.worktree);
                    }
                    return home !== null && samePath(rec.diyHome, home);
                });
                // 禁止 agent 停生产实例（#119）：缺省目标（= --home）或记录里任何一个生产根都算触及 prod。
                const touchesProd =
                    (defaultTarget && home !== null && isProdHome(home)) ||
                    records.some((rec) => isProdHome(rec.diyHome));
                assertAgentProdLifecycleAllowed({ action: 'stop', touchesProd });
                const stopped: InstanceRecord[] = [];
                for (const rec of records) {
                    if (await stopOne(rec.pid)) stopped.push(rec);
                }
                // 注册表没记录时，拿 app.port 里的端口试一次（老版本起的无注册表实例）。
                // 记录不证明存活，只是候选地址；身份仍由回包校验。
                if (defaultTarget && stopped.length === 0) {
                    const config = await configOf(moduleDir, input);
                    const mine = await probeIt(config);
                    if (mine !== null && (await stopOne(mine.pid))) {
                        const now = localISOString(new Date());
                        stopped.push({
                            pid: mine.pid,
                            app: 'diy',
                            launch: config.launch,
                            worktree: null,
                            name: null,
                            mode: null,
                            port: mine.port,
                            pingPort: null,
                            diyHome: mine.home,
                            variant: config.launch,
                            env: config.env,
                            argv: [],
                            cwd: '',
                            startedAt: now,
                            updatedAt: now,
                            parents: [],
                        });
                    }
                }
                return { stopped: stopped.length, instances: stopped.map(rowOf) };
            },
            port: async ({ input }) => {
                const mine = await probeIt(await configOf(moduleDir, input));
                if (mine === null) throw new Error('本数据根上没有在跑的实例');
                return mine.port;
            },
            home: async ({ input }) => (await configOf(moduleDir, input)).home,
            'migrate-home': async ({ input }) => {
                // 停实例 / 搬生产数据根：agent 不能干（同 #119 那条守卫）；人在终端敲的照常。
                // --dry-run 只读（不杀进程、不动文件）—— 托管 agent 也允许看计划
                if (input['dry-run'] !== true) {
                    assertAgentProdLifecycleAllowed({ action: 'migrate-home', touchesProd: true });
                }
                const state = await classifyMigrate();
                const base = { legacy: state.legacy, target: state.target };
                if (state.kind === 'none') {
                    return { status: 'none' as const, ...base, stopped: [], moved: [], backup: null };
                }
                if (state.kind === 'conflict') {
                    throw new Error(
                        `旧数据根 ${state.legacy} 和新数据根 ${state.target} 都有 diy.db —— 两份都像真数据，不替你选。\n` +
                            '  确认要留哪份：把不要的那份 diy.db（连同 -wal / -shm）挪走或改名，再跑 diy migrate-home；' +
                            '桌面端打开 diy 也可在迁移页里选一份保留',
                        { cause: { code: 'home-migrate/conflict' } },
                    );
                }
                if (input['dry-run'] === true) {
                    return { status: 'ready' as const, ...base, stopped: [], moved: [], backup: null };
                }
                // 先停旧家 / 新家上的活实例（实时端口探测 + /api/info 自报 home，不依赖注册表记录）：
                // 迁移会把旧家搬走，不能让活进程还读写它
                const stopped: number[] = [];
                for (const inst of await discover([state.legacy, state.target])) {
                    if (await stopOne(inst.pid)) stopped.push(inst.pid);
                }
                const result = await runMigrate();
                return {
                    status: 'migrated' as const,
                    legacy: result.legacy,
                    target: result.target,
                    stopped,
                    moved: result.moved,
                    backup: result.backup,
                };
            },
            web: webHandler(moduleDir),
        },
    };
}
