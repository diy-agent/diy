// server/config.ts —— diy 的**运行配置唯一真源**：数据根 / 端口 / 环境 / 入口名 / 产物目录。
//
// 输入面只有一处：**入口的 argv**（声明在 src/cli/options.ts，zod + `.cliOption()`，
// 与 CLI 用的是同一个解析器 `@diy-agent/rpc/cli`）。本文件**不读**任何 `DIY_*` 环境变量。
//
// 为什么不读环境（##dev-app 构建对齐的后续）：
//   · 环境变量谁都能改、看不见、还继承 —— 外层 shell / agent 里漏出来的 `DIY_ENV=production`
//     会让一次 `./sha.sh lab` 去写生产数据根（实测现场：lab 找不到实例、数据写进真库）；
//   · 同一个参数有三种写法（`--port` / `DIY_PORT` / `<home>/app.port` 记录），
//     「这次到底监听哪个端口」没有一处能答全；
//   · 变体（variant）曾同时兼任「运行空间」与「产物目录」，于是 dev 与 prod 的产物目录名不同，
//     `bin/diy` 得先猜变体才能找到产物 —— 猜法一旦和 sha.sh 不一致就静默跑旧的。
//
// 现在的规矩：
//   · **mode**（production / development / test）由入口声明：生产入口 production，dev 入口
//     development，测试 test。不是参数，不来自环境（它描述「我是谁」，不是「用户要什么」）。
//   · **launch**（入口名，注册表自报）缺省由 mode 推（prod / lab / test），staging 显式给。
//   · **数据根 / 端口 / 名字 / 工具面**一律来自 argv（`--home` / `--port` / `--name` / `--tools`）。
//   · **产物目录固定** `<appRoot>/build/prod/{web,server,cli}`：一个包目录一份产物。
//     多份并存靠 worktree（每个 worktree 有自己的 build/），不靠 `<variant>/` 子目录。
//
// 环境变量仍然**出**（`DIY_MODEL_CONFIG` 是给 entity-runtime 的信号，下游库读它），但不**进** ——
// 而且出的时候是**赋值**（`=`，不是 `??=`）：数据根说了算，外层的同名变量不许劫持它。
//
// 纯函数尽量多：端口裁决 / 数据根裁决 / 生产根判据都有单测（tests/config.test.ts），
// 因为这三条都是「错了不会报错，只会静默用错数据」的类型。

import { DEFAULT_COMPACT_SETTINGS, normalizeCompactSettings, type CompactSettings } from '@diy-agent/compaction';
import { migrateModelLayout } from '@diy-agent/model-catalog';

import { dump as dumpCompactYaml, load as loadCompactYaml } from 'js-yaml';

import { DEFAULT_CONTENT_RETENTION, type ContentRetentionPolicy } from './retention';
import { existsSync } from 'node:fs';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { homedir, userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';

/** 产物里的 app 标识（`/api/info` 自报、注册表 `app` 字段、探活判据共用一处） */
export const APP_ID = 'diy';

/** 数据根里的库文件名（真源；旧版叫 `diy2.db`，起服务时由 adoptLegacyDbFileName 改名） */
export const DB_FILE_NAME = 'diy.db';

/** 库文件的历史名（只在「识别 / 改名旧数据」处用，不写新库） */
export const LEGACY_DB_FILE_NAME = 'diy2.db';

/**
 * 数据根里的库文件路径：`diy.db` 优先；还没改名（只有旧名 `diy2.db`）时指旧文件，
 * 让改名前的只读命令（sessions / runs / usage 等）照样读得到。
 */
export function dbPathOf(home: string): string {
    const current = join(home, DB_FILE_NAME);
    if (existsSync(current)) return current;
    const legacy = join(home, LEGACY_DB_FILE_NAME);
    if (existsSync(legacy)) return legacy;
    return current;
}

/**
 * 生产缺省端口（全局命令 `diy` 的「门牌」）。
 *
 * 只是**缺省**，不是身份：真正的端口永远看 `<home>/app.port` 或 `--port`。
 * 非生产不吃这个数（见 `resolvePort`），否则多 worktree 的 lab 实例会把生产门牌占住。
 */
export const PROD_DEFAULT_PORT = 5192;

/** 产物根目录名：一个包目录一份产物（`<appRoot>/build/prod/{web,server,cli}`） */
export const BUILD_DIR_NAME = 'prod';

/** 缓存 TTL 兜底缺省：24h（无历史数据时的兜底上界；#321） */
// default-params-ok: 缓存 TTL 兜底的配置缺省值（用户 #321 确认默认 24h；非法 / 越界回落它）
export const DEFAULT_CACHE_TTL_FALLBACK_MS = 24 * 60 * 60_000;
/** 缓存 TTL 兜底合法范围：1 分钟 ~ 7 天（越界 / 非法回落 24h） */
export const CACHE_TTL_FALLBACK_MIN_MS = 60_000;
export const CACHE_TTL_FALLBACK_MAX_MS = 7 * 24 * 60 * 60_000;
/** 非法 / 越界 → 24h；合法 → 取整（毫秒） */
export function normalizeCacheFallbackTtlMs(value: unknown): number {
    if (
        typeof value === 'number' &&
        Number.isFinite(value) &&
        value >= CACHE_TTL_FALLBACK_MIN_MS &&
        value <= CACHE_TTL_FALLBACK_MAX_MS
    ) {
        return Math.floor(value);
    }
    return DEFAULT_CACHE_TTL_FALLBACK_MS;
}

export type DiyEnv = 'production' | 'development' | 'test';
/** 启动时自动恢复未投递消息：`auto` = 恢复，`off` = 不恢复（等人手动） */
export type ResumeMode = 'auto' | 'off';
/**
 * Store 跑在哪（u11）：`isolated` = 子进程托管（慢查询不卡主线程）；`inline` = 同进程（今天的行为）。
 * 缺省：生产 isolated，开发 / 测试 inline（fork 的成本不该摊给单测）。
 */
export type DbMode = 'isolated' | 'inline';
/** 端口从哪来：显式 argv / `app.port` 记录（仅非生产） / 缺省 */
export type PortSource = 'cli' | 'recorded' | 'default';

/** 入口给的那几个参数（argv 解析后的形状；声明在 src/cli/options.ts） */
export interface ConfigOverrides {
    home?: string | undefined;
    port?: number | undefined;
    name?: string | undefined;
    launch?: string | undefined;
    /** 工具面：shell = 带 bash；files = 只读文件工具 */
    tools?: 'shell' | 'files' | undefined;
    /** 一轮的步数上限（`--max-steps`）；缺省 = 内核 200 */
    maxSteps?: number | undefined;
    /** 单条 bash 命令的超时（`--bash-timeout-ms`）；缺省 = 内核 300s */
    bashTimeoutMs?: number | undefined;
    /** 所有工具的统一硬超时（`--tool-timeout-ms`）；缺省 = 内核 600s（Work #330 u1） */
    toolTimeoutMs?: number | undefined;
    // 压缩预算不再是运行参数：上限是全局常量（`DEFAULT_BUDGET`），
    // 手工压缩在 UI 上按「保留最近几轮」调（2026-11-25 对齐 diy1 的 keepRounds）。
    /** 显式放行生产数据根（只给 dev 入口用；生产入口不需要） */
    allowProdHome?: boolean | undefined;
    /** 启动后要不要自动恢复未投递消息（`--resume auto|off`）；缺省 off（见 `resolveResume`） */
    resume?: ResumeMode | undefined;
    /** 显式 UI 产物目录（调试用；缺省 `<buildRoot>/web`，不存在 = 不提供静态） */
    webDir?: string | undefined;
    /** Store 跑哪（`--db-mode isolated|inline`）；缺省：生产 isolated，其余 inline */
    dbMode?: DbMode | undefined;
}

export interface DiyConfig {
    app: typeof APP_ID;
    /** 数据根（唯一写盘位置：diy.db / app.port / 日志 / 设备级知识库） */
    home: string;
    /**
     * 设备根（`~/.diy` = 生产数据根）：设备级知识库 `<设备根>/knowledge` 的位置。
     * 与 `home` **分开**：lab 实例的 home 是 `run/diy/lab`，设备库仍是这一份。
     */
    deviceHome: string;
    /** 运行环境（production 之外的专属能力判据）—— 由入口声明，不是参数 */
    env: DiyEnv;
    /** 入口名（prod / lab / staging / test…）：注册表自报 + 数据根缺省的分层名 */
    launch: string;
    /** 首选端口；0 = 让内核分配 */
    port: number;
    portSource: PortSource;
    /** 端口记录（`<home>/app.port` 的内容）；无记录 / 坏内容 = null。**不是**存活证据 */
    recordedPort: number | null;
    /** 端口记录文件（`<home>/app.port`；监听成功后回写实际端口，**退出不删**） */
    portFile: string;
    /** sqlite 数据库文件 */
    dbPath: string;
    /** 本包根目录（`apps/diy`，发布形态是 node_modules 下的包目录） */
    appRoot: string;
    /** 产物根（`<appRoot>/build/prod`；web / server / cli 都在它下面） */
    buildRoot: string;
    /** git worktree 根（不在仓库里 = null，例如 npm 安装的发布形态） */
    repoRoot: string | null;
    /**
     * 启动时所在的目录（`./sha.sh lab` 跑在哪个目录里，就是哪个）。
     *
     * 用途：房间没自己的 dir、任务也没有 dir 时，bot 干活的地方。
     * 2026-12-05 用户定：「worktree 工作目录的事先按 sha lab 的启动目录」——
     * 在 `~/git/diy/diy.worktrees/<某个分支>` 里起 lab，bot 就该在这儿干活，
     * 而不是 `tasks.dir` 指的 prod main。
     *
     * **注意它是进程级的**：同一个 lab 服务多个房间时，没法按 run 区分「我这次在哪」。
     * 需要那样的时候要升级成显式参数（例如建实体时显式给 `dir`），不是改这里。
     */
    workDir: string;
    /** UI 产物目录；undefined = 不提供静态服务（开发期交给 vite） */
    webDir: string | undefined;
    /** 启动时自动恢复未投递消息：auto = 恢复；off = 不恢复（**缺省**，2026-12-16 用户裁「禁止自动启动会话」） */
    resume: ResumeMode;
    /** 业务存储执行内容的清理策略（`<home>/retention.json`；#15） */
    retention: ContentRetentionPolicy;
    /**
     * 数据根本身就是生产根（`isProdHome`）。
     *
     * 判据**只在 `isProdHome` 一处**；其它模块（dev 入口、日志自报）读这个布尔，
     * 不再各自比路径（2026-12-13 用户：「把状态维护放到自己的逻辑里，改到由 config 判断」）。
     */
    homeIsProd: boolean;
    /**
     * 端口被占时允不允许漂移。
     *
     * 依据是**对外监听的端口**：生产门牌固定（外部工具 / launchd 都认它），
     * 漂了就等于抣了门牌；非生产的缺省 / 记录端口本来就是「上次顺手用的」——
     * 被占了换一个不算意外（`cli` / `env` 显式点名的端口不在此列，撞了就该报错）。
     */
    portDrift: boolean;
    /**
     * 模型配置文件的路径 —— **恒等于** `<home>/model/config.yaml`（本实例自己的数据根）。
     *
     * 为什么是「恒给」而不是「找到才算」：entity-runtime 的解析链是
     * `DIY_MODEL_CONFIG` → `DIY_HOME/model/config.yaml`，而它历史上还有一档末档回指
     * `~/.diy/model.yaml`。「这里找不到就不给」等于把决定权交给下游库 —— 于是实例用自己的
     * 库、读别人的账号发请求（`diy web` 实测就落在 `~/.diy/model.yaml`）。恒给一个路径，
     * 下游没有别的档可落。
     */
    modelConfigPath: string;
    /**
     * 模型配置目录 —— **恒等于** `<home>/model`（`config.yaml` 所在目录，catalog 的 `home` 参数）。
     *
     * `config.yaml` 与 `sources/*.json`（多来源规格）都在它下面；catalog / snapshot 的读侧都按目录取。
     */
    modelDir: string;
    /** 实例名（`--name`），多实例时人认得出的身份；缺省 null */
    name: string | null;
    /**
     * 压缩配置（系统设置页「设置 → 压缩」写 `<home>/bot/compact/compact.yaml`；Work #334）。
     *
     * 字段与缺省见 `@diy-agent/compaction` 的 `CompactSettings` / `DEFAULT_COMPACT_SETTINGS`
     * （ratio 一对「到多少折 / 折到多少」：`ceilingRatio` 0.90 · `foldToRatio` 0.16；`triggerTokens` 已删）。
     */
    /**
     * 缓存 TTL 兜底（系统设置页「设置 → 压缩」写 `<home>/cache.json`；#321）。
     *
     *   · `fallbackTtlMs` —— 无历史数据（或样本不足）时的缓存 TTL 兜底，默认 24h；
     *     非法 / 越界（不在 1 分钟 ~ 7 天）一律回落 24h。
     */
    cache: {
        fallbackTtlMs: number;
    };
    compact: CompactSettings;
    /** 工具面：shell = 带 bash；files = 只读文件工具（`--tools files`） */
    tools: 'shell' | 'files';
    /** 裁决过程中的「本该报却没报」的事（被拒的生产根等）：入口负责打出来 */
    notes: string[];
    /** 一轮的步数上限（`--max-steps`）；undefined = 用内核缺省（200） */
    maxSteps: number | undefined;
    /** 单条 bash 命令的超时（`--bash-timeout-ms`）；undefined = 用内核缺省（300s，与 diy1 同值） */
    bashTimeoutMs: number | undefined;
    /** 所有工具的统一硬超时（`--tool-timeout-ms`）；undefined = 用内核缺省（600s） */
    toolTimeoutMs: number | undefined;
    /** Store 跑在哪（u11）：isolated = 存子进程托管，inline = 同进程 */
    dbMode: DbMode;
}

/** 真实家目录（**不读 `$HOME`**：测试 / 隔离实例会改写它，生产根判据不能跟着漂） */
export function realHomeDir(): string {
    try {
        return userInfo().homedir || homedir();
    } catch {
        return homedir();
    }
}

/**
 * 生产数据根：`~/.diy`（2026-12-23 改名 diy 后从历史 path `~/.diy2` 回正）。
 *
 * 历史沿革：最早 `~/.diy/diy`（与 diy1 的 `~/.diy` 并列）→ 2026-11-26 独立成 `~/.diy2` →
 * 2026-12-23 改名 diy 后回 `~/.diy`（旧的 `~/.diy` 内容按迁移脚本整体归档到
 * `~/.diy2/migration/old-diy`，现役 diy 数据搬到新 home）。旧两个路径仍在 `isProdHome` 里算生产根。
 *
 * 为什么是函数不是常量：`realHomeDir()` 每次现取（测试 / 隔离实例换 HOME 才生效）。
 */
export function prodHomeDir(): string {
    return join(realHomeDir(), '.diy');
}

/** 路径归一（`..` / `./` / 尾斜杠 / 符号链接都能对上），用于「是不是同一个数据根」的判据 */
export function samePath(a: string, b: string): boolean {
    return resolve(a) === resolve(b);
}

/** 入口名缺省：生产 prod，测试 test，其余 lab（staging 显式给） */
export function defaultLaunch(mode: DiyEnv): string {
    if (mode === 'production') return 'prod';
    if (mode === 'test') return 'test';
    return 'lab';
}

/**
 * 生产数据根：diy 的 `~/.diy`，外加**历史三个**（`~/.diy/diy`、`~/.diy2`、`~/.diy2/diy`）。
 * 判据只在这里一处；`resolveHome` 用它拦「dev 偷用生产根」，`describeConfig` 用它标「生产」。
 * 旧路径留着是有用的：迁移前遗留的目录仍算生产根，dev 入口不会去写脏它。
 */
export function isProdHome(home: string): boolean {
    const real = realHomeDir();
    return (
        samePath(home, prodHomeDir()) ||
        samePath(home, join(real, '.diy', 'diy')) ||
        samePath(home, join(real, '.diy2')) ||
        samePath(home, join(real, '.diy2', 'diy'))
    );
}

/** 是不是一个存在的文件 / 目录（不存在 / 没权限 / 路径怪 = false，不抛） */
async function isFile(path: string): Promise<boolean> {
    try {
        return (await stat(path)).isFile();
    } catch {
        return false;
    }
}

async function isDir(path: string): Promise<boolean> {
    try {
        return (await stat(path)).isDirectory();
    } catch {
        return false;
    }
}

/** 从某个目录向上找本包根（`package.json` 的 name 命中）—— 产物里也找得到 */
export async function findAppRoot(start: string): Promise<string | undefined> {
    let dir = resolve(start);
    for (let i = 0; i < 8; i++) {
        const manifest = join(dir, 'package.json');
        if (await isFile(manifest)) {
            try {
                const pkg = JSON.parse(await readFile(manifest, 'utf8')) as { name?: string };
                if (pkg.name === '@diy-agent/app-diy') return dir;
            } catch {
                /* 半截 / 坏 JSON：继续往上，不当致命错误 */
            }
        }
        // 源码态：CLI 现在住在 `pkgs.ts/app/diy-cli/src`（2026-12-22 拆包），往上走不到
        // `apps/diy` —— 在仓库根（`diy.yaml` + `apps/diy/package.json`）认出来并落到 app 根。
        if ((await isFile(join(dir, 'diy.yaml'))) && (await isFile(join(dir, 'apps', 'diy', 'package.json')))) {
            return join(dir, 'apps', 'diy');
        }
        const parent = dirname(dir);
        if (parent === dir) return undefined;
        dir = parent;
    }
    return undefined;
}

/** 当前是不是测试进程（vitest / bun test 都会设 NODE_ENV=test；vitest 另设 VITEST） */
function isTestRuntime(): boolean {
    return process.env['VITEST'] !== undefined || process.env['NODE_ENV'] === 'test';
}

/** 从某个目录向上找 git worktree 根（`diy.yaml` + `apps/` 是仓库的心跳；发布形态没有） */
export async function findRepoRoot(start: string): Promise<string | undefined> {
    let dir = resolve(start);
    for (let i = 0; i < 8; i++) {
        if ((await isFile(join(dir, 'diy.yaml'))) && (await isDir(join(dir, 'apps')))) return dir;
        const parent = dirname(dir);
        if (parent === dir) return undefined;
        dir = parent;
    }
    return undefined;
}

/** 产物根：`<appRoot>/build/prod`（**固定**，不跟 launch 走 —— 变体目录已废） */
export function buildRootOf(appRoot: string): string {
    return join(appRoot, 'build', BUILD_DIR_NAME);
}

/** UI 产物目录（`<buildRoot>/web`；是否存在由调用方判断） */
export function webDirOf(appRoot: string): string {
    return join(buildRootOf(appRoot), 'web');
}

/** 服务端产物入口（`<buildRoot>/server/index.mjs`；`bin/diy` / sha.sh 的 start 都认这个） */
export function serverEntryOf(appRoot: string): string {
    return join(buildRootOf(appRoot), 'server', 'index.mjs');
}

/** CLI 产物入口（`<buildRoot>/cli/index.mjs`） */
export function cliEntryOf(appRoot: string): string {
    return join(buildRootOf(appRoot), 'cli', 'index.mjs');
}

/**
 * 数据根裁决：显式 `--home` 优先；生产缺省 `~/.diy`；**非生产没给直接抛错**。
 *
 * 为什么不再按 launch 推导（2026-11-23 裁）：那条回落把数据根放进 `<appRoot>/build/<launch>/home`，
 * 也就是**产物树**里 —— `sha.sh clean` = `rm -rf ./build`，一次自愈就把库删了（真发生过）。
 * 现在路径只在入口脚本算（`run/diy/<label>`），server 只认显式值。
 *
 * 非生产下拿到**生产根** → 拒绝并抛错（浏览器里点错一个房间就写脏真库；不静默纠正）。
 */
export function resolveHome(opts: {
    mode: DiyEnv;
    explicit?: string | undefined;
    allowProdHome?: boolean | undefined;
}): { home: string } {
    const explicit = opts.explicit?.trim();
    if (explicit === undefined || explicit === '') {
        if (opts.mode === 'production') return { home: prodHomeDir() };
        throw new Error(
            '非生产实例必须显式给数据根：--home <dir>（或 DIY_HOME=<dir>）' +
                ' —— 生产入口缺省 ~/.diy，非生产不再按 launch 推导路径',
            { cause: { code: 'config/home-required' } },
        );
    }
    if (opts.mode !== 'production' && isProdHome(explicit) && opts.allowProdHome !== true) {
        throw new Error(`拒绝非生产入口使用生产数据根 ${explicit}` + '（确要如此：--home 加 --allow-prod-home）', {
            cause: { code: 'config/prod-home-refused' },
        });
    }
    return { home: resolve(explicit) };
}

/**
 * 自动续跑的裁决：**缺省 off**（2026-12-16 用户裁「禁止自动启动会话」）。
 *
 * 为什么不再按「真生产 auto」：`pendingByChat()` 分不清「上次重启打断的」与「几天前就停掉、
 * 投递行还挂着的」—— 2026-12-16 实测一次重启把 9 个早就停掉的会话一个个叫起来跑
 * （01a21533 等，全是历史脏行）。「上次重启断掉」的账只有 `store.interruptedByChat(bootAt)`
 * 分得清，那份清单由界面（`diy.recovery.list` + 标题栏提示卡）列出来让人勾选恢复。
 *
 * 显式 `--resume auto` 仍可开自动续跑 —— 认领也走 `interruptedByChat`（只上次重启断掉的）。
 * `mode` / `home` 仍收着（调用点与测试说得出语境），但缺省不再看它们。
 */
export function resolveResume(opts: { mode?: DiyEnv; home?: string; explicit?: ResumeMode | undefined }): ResumeMode {
    return opts.explicit ?? 'off';
}

/**
 * 端口裁决：`--port` > `app.port` 记录（仅非生产） > 缺省（生产 5192，其余 0）。
 *
 * 唯一特殊规则：**非生产不沿用记录里的 5192**（`PROD_DEFAULT_PORT`）。旧数据根里的
 * `app.port` 留着一堆 5192，dev 照单沿用就把生产门牌占住了 —— 与仓库 ##328 同一现场。
 *
 * `app.port` 的语义就一句话：**上次监听成功的端口，退出不删**。好处是「Ctrl-C 再起」与
 * 「改 server 代码自动重启（exit 75）」都还回同一个 URL —— 否则每次都换内核随机端口，
 * 书签 / 已开的标签页 / HMR 重连全指到旧地址。
 *
 * 但它**不是活体证据**：里面的数只说明「曾经用这个端口起过」。进程崩了（SIGKILL / OOM /
 * 断电）它不会变，端口释放后也可能被别人的实例占住。「现在有没有人在跑」一律靠探活
 * （`GET /api/info` 自报的 home + 注册表 pid），不要从"文件在不在 / 内容是什么"推存活。
 *
 * 生产**不把记录当监听端口**：生产的门牌固定 5192（外部工具 / launchd / 文档都认这个地址），
 * 不该让一次 `--port 5300` 把地址永久钉住。记录仍会被 `alreadyRunning` 当**探活候选**
 * （见 index.ts）—— 所以「生产正跑在 5300」这件事照样能被第二次 `diy` 发现并复用。
 */
export function resolvePort(opts: { mode: DiyEnv; cliPort?: number | undefined; recordedPort?: number | null }): {
    port: number;
    source: PortSource;
} {
    if (opts.cliPort !== undefined) return { port: opts.cliPort, source: 'cli' };
    // 记录只说明「上次用过」，所以只在本环境愿意沿用它时才当端口（生产固定门牌，不沿用）。
    const recorded = opts.recordedPort ?? null;
    if (opts.mode !== 'production' && recorded !== null && recorded !== PROD_DEFAULT_PORT) {
        return { port: recorded, source: 'recorded' };
    }
    return { port: opts.mode === 'production' ? PROD_DEFAULT_PORT : 0, source: 'default' };
}

/** 读 `<home>/app.port`（**记录**，不是存活证据）；不存在 / 坏内容 / 非法端口 → null */
export async function readPortFile(file: string): Promise<number | null> {
    try {
        const port = Number.parseInt((await readFile(file, 'utf8')).trim(), 10);
        return Number.isInteger(port) && port > 0 && port < 65536 ? port : null;
    } catch {
        return null;
    }
}

/**
 * 写 `<home>/app.port`（监听成功后调用；0 = 内核给的端口也能落）。
 *
 * **退出不删**是它存在的理由：这个数就是下次启动要还回去的 URL。
 * 别再给它加"删除入口" —— 删了就是每次都换内核随机端口（书签失效）；
 * 也别拿它的存在当存活证据 —— 那是探活的活。
 */
export async function writePortFile(file: string, port: number): Promise<void> {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, `${port}\n`, 'utf8');
}

/** 组装运行配置（**唯一入口**：server / dev / bin 的 CLI 产物都从这拿）。
 *
 * 异步：内部要探 `package.json` / `diy.yaml` / `app.port` / `model.yaml` / UI 产物目录，
 * 这些读操作一律走 `fs/promises`（##408 sync-io 护栏；启动期「没有并发」不是留同步 IO 的理由 ——
 * 全仓口径统一才不会有人照着抄一个进去）。
 */
export async function resolveConfig(opts?: {
    /** 调用方所在目录（用来向上找 appRoot / repoRoot）；发布形态给 bin 目录即可 */
    moduleDir?: string;
    /**
     * **用户启动时所在的目录**（`./sha.sh lab` 跑在哪个目录）。
     *
     * 为什么不复用 `moduleDir`：dev 入口传的是 `import.meta.dirname`
     * （`apps/diy/server` 那个源文件目录），用来找 appRoot 是对的，
     * 但拿它当 bot 的工作目录就等于让 bot 在源码子目录里干活 —— 错得很隐蔽。
     * 不给就退回 `process.cwd()`（那正是人敲命令的地方）。
     */
    launchDir?: string;
    /** 入口声明的环境（生产入口 production，dev 入口 development，测试 test） */
    mode?: DiyEnv;
    /** argv 解析后的参数（声明在 src/cli/options.ts） */
    overrides?: ConfigOverrides;
}): Promise<DiyConfig> {
    const mode: DiyEnv = opts?.mode ?? 'production';
    const overrides = opts?.overrides ?? {};
    const moduleDir = opts?.moduleDir ?? process.cwd();
    const appRoot = (await findAppRoot(moduleDir)) ?? (await findAppRoot(join(moduleDir, '..'))) ?? resolve(moduleDir);
    const repoRoot = (await findRepoRoot(appRoot)) ?? null;

    const notes: string[] = [];
    const { home } = resolveHome({
        mode,
        explicit: overrides.home,
        allowProdHome: overrides.allowProdHome,
    });
    // 护栏（2026-12-29 事故）：测试进程里的 resolveConfig **绝不允许**落到生产数据根。
    // 下面会跑模型配置自动迁移（migrateModelLayout）—— 一个没传 overrides.home 的测试就能把
    // ~/.diy 的真配置搬走 / 改名 .bak（真发生过：生产 app 读不到 model.yaml）。
    if (isTestRuntime() && isProdHome(home)) {
        throw new Error(
            `测试进程里的 resolveConfig 不允许落到生产数据根 ${home}（测试必须显式传 overrides.home 指向临时目录）`,
            { cause: { code: 'config/test-prod-home' } },
        );
    }
    // 标签只由 `--launch` / mode 决定（2026-12-13 用户裁：删掉「拿数据根目录名当标签」那段）。
    // 代价已知：手敲 `diy web --home run/diy/lab` 不传 `--launch` 时自报 `prod` —— 启动行会写
    // 「开发/prod」；`sha.sh` 调 CLI 时一律带 `--launch`，主路径碰不到。
    const launch = overrides.launch?.trim() || defaultLaunch(mode);

    const portFile = join(home, 'app.port');
    const recordedPort = await readPortFile(portFile);
    const { port, source } = resolvePort({ mode, cliPort: overrides.port, recordedPort });

    const buildRoot = buildRootOf(appRoot);
    const defaultWebDir = join(buildRoot, 'web');
    const explicitWebDir = overrides.webDir?.trim();
    const webDir =
        explicitWebDir !== undefined && explicitWebDir !== ''
            ? resolve(explicitWebDir)
            : (await isDir(defaultWebDir))
              ? defaultWebDir
              : undefined;

    // 模型配置 = **本数据根 `model/` 目录里的那一份**，没有第二档（2026-11-24 裁；2026-12-29 迁到 model/）。
    //
    // 删掉的两档：`--model-config`（让测试/调试能指到任意文件 —— 但「一份数据根一份配置」
    // 才是判据，测试换 `--home` 就够）与「生产根回落 `~/.diy/model.yaml`」。后者最要命：
    // 它按 home 位置判定（父目录是 `~/.diy` 就算生产），于是 `~/.diy/diy` 这个数据根
    // 天然会去读 **diy1 的** `~/.diy/model.yaml` —— 数据根隔离了、配置没隔离，
    // 症状是「没配任何东西也能发请求，账目限流缓存全记在别人账号上」。
    const modelDir = join(home, 'model');
    const modelConfigPath = join(modelDir, 'config.yaml');

    // 旧模型配置一次性自动迁移（<home>/model.yaml + providers.custom.yaml + data/models.dev.json
    // → <home>/model/；只在 <home>/model/ 尚不存在且旧文件在时动手，原文件改名 .bak）。
    // 放在这里（而不是各入口各调一遍）：所有走 resolveConfig 的实例启动时都过这一刀；
    // 迁完只认新路径（catalog 读侧不再读旧文件）。
    const modelMigration = migrateModelLayout(home);
    if (modelMigration.migrated) {
        const moved = modelMigration.moved.map((item) => `${item.from} → ${item.to}`).join('；');
        notes.push(
            `[diy] 模型配置已迁移到 ${modelDir}：${moved}` +
                (modelMigration.backups.length === 0 ? '' : `（旧文件已改名 .bak：${modelMigration.backups.join('、')}）`),
        );
    }
    for (const issue of modelMigration.issues) notes.push(`[diy] 模型配置迁移：${issue}`);

    return {
        app: APP_ID,
        home,
        deviceHome: prodHomeDir(),
        env: mode,
        launch,
        port,
        portSource: source,
        recordedPort,
        portFile,
        dbPath: dbPathOf(home),
        appRoot,
        buildRoot,
        repoRoot,
        // 启动目录 = 人敲命令的地方（**不是** moduleDir：dev 那个传的是源码目录）
        workDir: opts?.launchDir ?? process.cwd(),
        webDir,
        resume: resolveResume({ mode, home, explicit: overrides.resume }),
        retention: { ...DEFAULT_CONTENT_RETENTION, ...(await retentionOverridesOf(home)) },
        homeIsProd: isProdHome(home),
        portDrift: mode !== 'production',
        modelConfigPath,
        modelDir,
        name: overrides.name?.trim() || null,
        cache: { fallbackTtlMs: await cacheOverridesOf(home) },
        compact: await compactSettingsOf(home),
        tools: overrides.tools === 'files' ? 'files' : 'shell',
        notes,
        // 没给 = 用内核缺省；正数才覆盖（0 步 = 每轮直接掐停，不是想要的语义，故下限 1）
        maxSteps: overrides.maxSteps,
        // 同上：不写就用内核缺省（300s）；显式正整数才覆盖（0 在这里没有"不限"的语义）
        bashTimeoutMs: overrides.bashTimeoutMs,
        toolTimeoutMs: overrides.toolTimeoutMs,
        // Store 整进程托管（u11）：生产缺省 isolated（慢 SQL 不卡主线程）；开发 / 测试缺省 inline
        dbMode: overrides.dbMode ?? (mode === 'production' ? 'isolated' : 'inline'),
    };
}

/**
 * 数据根里没有模型配置（`<home>/model/config.yaml`）时的提示。
 *
 * 「没有」是一个**明确状态**，不是「再去找一份能用的」：模型面整体失效（目录空、发不出去），
 * UI 顶部挂横幅，唯一出路是在那份路径上写配置 —— 出口在应用里（「设置 → 模型」页会经
 * `models.saveProvider` / `saveAccount` 写它），**不能指向仓库脚本**：发布产物没有 `scripts/`。
 */
export function modelConfigHint(config: DiyConfig): string | null {
    // sync-io-ok: 启动期同步自报「配置在不在」（只判存在、不读内容）；调用方在 async 上下文之外，改异步会把启动链全变 async
    if (existsSync(config.modelConfigPath)) return null;
    return (
        `[diy] 没有模型配置：${config.modelConfigPath}（不会去别处找）→ 模型面不可用，UI 顶部有横幅；` +
        `在应用「设置 → 模型」里填 provider 与 key（会写到这份文件），或直接写它`
    );
}

/** 启动时的一行自报（诊断「我连的是谁 / 数据在哪」的唯一线索） */
export function describeConfig(config: DiyConfig, actualPort?: number): string {
    // 「生产」由**数据根**判定，不由入口声明的 env 判定：`diy web --home run/diy/lab`
    // 是生产入口 + 沙箱数据，按 env 说会打出「生产/lab home=…/run/…」——自相矛盾的一行日志，
    // 而人正是靠这一行确认「我连的是哪个库」。
    const where = config.homeIsProd ? '生产' : config.env === 'test' ? '测试' : '开发';
    // 实际监听端口可能不等于 config.port（0 = 内核分配、粘性端口被占后漂移）：
    // 自报以**实际**为准，否则这行日志在「到底连哪个端口」这件事上说谎。
    const shown = actualPort ?? config.port;
    // 不带 `[diy]` 前缀：终端那层前缀由日志装配（./log 的 source = `diy:<模块>`）统一给，
    // 调用点只交正文。抄两遍会打出 `[diy:boot] [diy] 生产/prod …`。
    return (
        `${where}/${config.launch} home=${config.home} db=${config.dbPath} ` +
        `port=${shown === 0 ? '0(内核分配)' : shown}(${config.portSource})`
    );
}

/**
 * `<home>/cache.json` 的缓存 TTL 兜底（#321；只管这一个兜底项，compact 触发线仍在 compact.json）。
 * 读失败 / 非法值 / 越界一律回 24h（兜底配置不该挡住启动）。
 */
async function cacheOverridesOf(home: string): Promise<number> {
    try {
        const raw = await readFile(join(home, 'cache.json'), 'utf8');
        const parsed = JSON.parse(raw) as { fallbackTtlMs?: unknown };
        return normalizeCacheFallbackTtlMs(parsed.fallbackTtlMs);
    } catch {
        return DEFAULT_CACHE_TTL_FALLBACK_MS;
    }
}

/**
 * 压缩配置的落盘位置（相对 `<home>`）：`<home>/bot/compact/compact.yaml`（Work #334）。
 *
 * 为什么单独一个文件而不是塞进 `model.yaml`：那是**模型目录**的配置（provider / 账号 /
 * 价目），压缩策略是运行行为；混在一起会让「换模型」与「调压缩」互相牵动。
 */
export const COMPACT_CONFIG_PATH = join('bot', 'compact', 'compact.yaml');

/** 压缩配置的绝对路径（`<home>/bot/compact/compact.yaml`） */
export function compactConfigPathOf(home: string): string {
    return join(home, COMPACT_CONFIG_PATH);
}

/** 写压缩配置（`<home>/bot/compact/compact.yaml`；目录不存在则建）。归一后的全量写盘。 */
export async function writeCompactSettings(home: string, settings: CompactSettings): Promise<void> {
    const file = compactConfigPathOf(home);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, dumpCompactYaml(settings), 'utf8');
}

/**
 * 读 `<home>/bot/compact/compact.yaml`（YAML；字段与缺省见 `CompactSettings`）。
 *
 * 旧 `<home>/compact.json` 兼容：新文件不在（或读坏了）时读它并归一一次（只映射仍存在的
 * `keepTurns` 等字段；`triggerTokens` 已删 —— 归一器会忽略并出声）。
 * 读失败（没有文件 / 解析坏了）一律回缺省 —— 压缩配置不该挡住启动。
 */
async function compactSettingsOf(home: string): Promise<CompactSettings> {
    try {
        const raw = await readFile(compactConfigPathOf(home), 'utf8');
        return normalizeCompactSettings(loadCompactYaml(raw));
    } catch {
        /* 新文件不在 / 读坏了 → 试旧 compact.json（兼容一次） */
    }
    try {
        const raw = await readFile(join(home, 'compact.json'), 'utf8');
        return normalizeCompactSettings(JSON.parse(raw) as unknown);
    } catch {
        return { ...DEFAULT_COMPACT_SETTINGS };
    }
}


/**
 * `<home>/retention.json` 的执行内容清理覆盖项（#15；策略可配置）。
 * 读失败 / 非法值一律回缺省（清理策略不该挡住启动）。
 */
async function retentionOverridesOf(home: string): Promise<Partial<ContentRetentionPolicy>> {
    try {
        const raw = await readFile(join(home, 'retention.json'), 'utf8');
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        const out: Partial<ContentRetentionPolicy> = {};
        const idle = parsed['archiveIdleDays'];
        if (typeof idle === 'number' && Number.isFinite(idle) && idle > 0) out.archiveIdleDays = Math.floor(idle);
        const tool = parsed['toolKeepDays'];
        if (typeof tool === 'number' && Number.isFinite(tool) && tool >= 0) out.toolKeepDays = Math.floor(tool);
        const interval = parsed['sweepIntervalHours'];
        if (typeof interval === 'number' && Number.isFinite(interval) && interval > 0) out.sweepIntervalHours = interval;
        return out;
    } catch {
        return {};
    }
}
