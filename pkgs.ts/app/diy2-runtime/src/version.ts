// version.ts —— app 构建身份（2026-12-20 用户裁：开发构建必须每次可区分）。
//
// 背景（上一个口径的毛病）：version 直接取 `apps/diy2/package.json` 的 `version`（恒 `0.0.1`），
// 本地 `./sha.sh build prod` 发布很多次仍是同一个 `0.0.1` —— 花费分析按 version 收敛 bug 告警、
// 版本维度表按 version 聚合，于是把旧构建的 self bug 当「当前版本」，总搞错。
//
// 统一版本规范（2026-12-24 与 diy.release 对齐，全仓一张表见 `docs/toolchain.md`「版本规则」）：
//   三词各管一段 —— 正式版 `X.Y.Z`（`latest`）· next 候选 `X.Y.Z-next.N`（`next`）· **dev 构建身份**
//   `<base 核心三段>-dev.<stamp>.<commit>[.dirty]`（本文件定义的这一串）。前两个是发布线，归 changesets /
//   `./sha.sh release` 管；dev 构建身份平时只作本地/生产 `app_version`（不发布），发测试包时由
//   `./sha.sh release dev` 原样拿它当发行版本号 → dist-tag `dev`（`canary` 一词已退役）。
//   汇报里说「app 构建身份」，不要裸叫「版本」（正式版本号以 changesets 的数字为准）。
//
// · **base = `apps/diy2/package.json` 的 `version`**（同源于发布线；发布线自己怎么变它都跟随）。
//   changesets pre 模式会把它写成 `0.0.5-next.0` 这类带 prerelease 的值 → 取**核心三段 X.Y.Z** 拼 dev 后缀。
//   读不到 / 不是合法 semver → 构建失败 / 启动失败（不兜底）。
//
// · **构建身份 version = `<base 核心三段>-dev.<stamp>.<commit>[.dirty]`** —— 每次构建一个可区分的 semver
//   prerelease（排序按 stamp 数字段 = 构建先后；commit 供识别代码；工作区脏加 `.dirty`）：
//     · stamp  = 构建时刻 UTC `YYYYMMDDHHmm`（12 位数字段；环境变量 `DIY2_BUILD_STAMP` 可覆盖）
//     · commit = 构建期 `git rev-parse --short HEAD`（7~40 位小写 hex；`DIY2_BUILD_COMMIT` 可覆盖）
//     · dirty  = 工作区有没有未提交改动（`git status --porcelain`；`DIY2_BUILD_DIRTY` true/false 可覆盖）
//   **仅版本号这一处 stamp 用 UTC**（semver 预发布号数字段要跨时区可比、排序稳定）；日志 / 文档 / 其它时间戳
//   仍守 `docs/standards/time.md` 的本地时区+偏移。
//   构建期 `vite.server.config.ts` 读一次 → `define` 注入 `__DIY2_APP_VERSION__` / `__DIY2_BUILD_COMMIT__`；
//   源码直跑（dev，没有 define）→ 启动时按同一套公式现算（每次进程启动一个构建身份）。
//
// 用途：`agent_turn_requests.app_version` 记每条请求当时的构建版本 → 花费分析的「我们破坏缓存」
// 告警只认当前构建版本、版本维度表按构建区分；commit 另列供显示 / 排障。

import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

declare const __DIY2_APP_VERSION__: string | undefined;
declare const __DIY2_BUILD_COMMIT__: string | undefined;

const execFileP = promisify(execFile);

/** 合法 semver（含 prerelease / build metadata，与 node-semver 的接受面一致） */
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

/** base 的核心三段 X.Y.Z：package.json 的 version 可能是 `0.0.5-next.0`（changesets pre 模式），拼 dev 后缀只用核心三段 */
function coreOf(base: string): string {
    const m = SEMVER_RE.exec(base);
    if (m === null) return '';
    return `${m[1]}.${m[2]}.${m[3]}`;
}
/** 构建时刻：UTC YYYYMMDDHHmm（12 位数字，作为 semver prerelease 的数字段） */
const STAMP_RE = /^\d{12}$/;
/** commit 标识：7~40 位小写十六进制（`git rev-parse --short HEAD` 缺省 7 位） */
const COMMIT_RE = /^[0-9a-f]{7,40}$/;

/** 一次构建的身份：构建版 version + commit */
export interface BuildIdentity {
    /** 构建身份 version（`<base 核心三段>-dev.<stamp>.<commit>[.dirty]`） */
    readonly version: string;
    /** git 短 commit */
    readonly commit: string;
    /** 构建时工作区是否有未提交改动 */
    readonly dirty: boolean;
    /** 构建时刻 UTC YYYYMMDDHHmm */
    readonly stamp: string;
}

function assertSemver(value: unknown, source: string): string {
    if (typeof value !== 'string' || !SEMVER_RE.test(value)) {
        throw new Error(`app 版本非法（${source}）：${JSON.stringify(value)} 不是合法 semver`, {
            cause: { code: 'diy2/app-version-invalid' },
        });
    }
    return value;
}

function assertCommit(value: unknown, source: string): string {
    if (typeof value !== 'string' || !COMMIT_RE.test(value)) {
        throw new Error(`build commit 非法（${source}）：${JSON.stringify(value)} 不是 7~40 位小写十六进制`, {
            cause: { code: 'diy2/build-commit-invalid' },
        });
    }
    return value;
}

function assertStamp(value: unknown, source: string): string {
    if (typeof value !== 'string' || !STAMP_RE.test(value)) {
        throw new Error(`build stamp 非法（${source}）：${JSON.stringify(value)} 不是 UTC YYYYMMDDHHmm`, {
            cause: { code: 'diy2/build-stamp-invalid' },
        });
    }
    return value;
}

/** 从 `<appRoot>/package.json` 读 base version（发布线）；读不到 / 非法 → 抛错 */
export async function readPackageVersion(appRoot: string): Promise<string> {
    const path = join(appRoot, 'package.json');
    let manifest: unknown;
    try {
        manifest = JSON.parse(await readFile(path, 'utf8'));
    } catch (error) {
        throw new Error(`读不到 app 版本：${path}（${error instanceof Error ? error.message : String(error)}）`, {
            cause: { code: 'diy2/app-version-missing' },
        });
    }
    const version =
        typeof manifest === 'object' && manifest !== null ? (manifest as { version?: unknown }).version : undefined;
    return assertSemver(version, path);
}

async function gitShortCommit(appRoot: string): Promise<string> {
    let out: string;
    try {
        out = String(
            (await execFileP('git', ['rev-parse', '--short', 'HEAD'], { cwd: appRoot, encoding: 'utf8' })).stdout,
        );
    } catch (error) {
        throw new Error(
            `取不到 build commit：git rev-parse --short HEAD 在 ${appRoot} 失败（${
                error instanceof Error ? error.message : String(error)
            }）`,
            { cause: { code: 'diy2/build-commit-missing' } },
        );
    }
    return assertCommit(out.trim(), 'git rev-parse --short HEAD');
}

/**
 * 当前构建的 commit 标识：构建注入 → `DIY2_BUILD_COMMIT` 环境变量 → `git rev-parse --short HEAD`。
 * 都取不到 / 非法 → 抛错（不兜底）。
 */
export async function buildCommitOf(appRoot: string, env: NodeJS.ProcessEnv = process.env): Promise<string> {
    if (typeof __DIY2_BUILD_COMMIT__ === 'string') {
        return assertCommit(__DIY2_BUILD_COMMIT__, 'define __DIY2_BUILD_COMMIT__');
    }
    const fromEnv = env['DIY2_BUILD_COMMIT'];
    if (fromEnv !== undefined && fromEnv !== '') return assertCommit(fromEnv, 'DIY2_BUILD_COMMIT');
    return gitShortCommit(appRoot);
}

function parseDirtyFlag(value: string, source: string): boolean {
    if (value === 'true' || value === '1') return true;
    if (value === 'false' || value === '0') return false;
    throw new Error(`build dirty 标记非法（${source}）：${JSON.stringify(value)}（要 true/false/1/0）`, {
        cause: { code: 'diy2/build-dirty-invalid' },
    });
}

/** 构建时工作区是否脏：`DIY2_BUILD_DIRTY` 环境变量 → `git status --porcelain`（无输出 = 干净） */
export async function buildDirtyOf(appRoot: string, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
    const fromEnv = env['DIY2_BUILD_DIRTY'];
    if (fromEnv !== undefined && fromEnv !== '') return parseDirtyFlag(fromEnv, 'DIY2_BUILD_DIRTY');
    let out: string;
    try {
        out = String(
            (await execFileP('git', ['status', '--porcelain'], { cwd: appRoot, encoding: 'utf8' })).stdout,
        );
    } catch (error) {
        throw new Error(
            `取不到工作区状态：git status --porcelain 在 ${appRoot} 失败（${
                error instanceof Error ? error.message : String(error)
            }）`,
            { cause: { code: 'diy2/build-dirty-missing' } },
        );
    }
    return out.trim() !== '';
}

/** 构建时刻 UTC YYYYMMDDHHmm：`DIY2_BUILD_STAMP` 环境变量 → 现在（UTC） */
export function buildStampOf(env: NodeJS.ProcessEnv = process.env, now: Date = new Date()): string {
    const fromEnv = env['DIY2_BUILD_STAMP'];
    if (fromEnv !== undefined && fromEnv !== '') return assertStamp(fromEnv, 'DIY2_BUILD_STAMP');
    // UTC 是有意的：构建戳要跨机器 / 跨时区可比（semver 预发布号约定，见上面函数注释）
    const iso = now.toISOString(); // time-caliber-ok: 构建戳 UTC YYYYMMDDHHmm（semver 预发布号约定）
    return assertStamp(`${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}${iso.slice(11, 13)}${iso.slice(14, 16)}`, 'now');
}

/** 拼构建身份 version：`<base 核心三段>-dev.<stamp>.<commit>[.dirty]`（合法 semver prerelease） */
export function formatDevVersion(input: {
    readonly base: string;
    readonly commit: string;
    readonly stamp: string;
    readonly dirty: boolean;
}): string {
    const core = typeof input.base === 'string' ? coreOf(input.base) : '';
    if (core === '') {
        throw new Error(
            `base 版本非法（package.json version）：${JSON.stringify(input.base)} 必须是合法 semver（X.Y.Z，允许 ` +
                `-next.N 之类 prerelease；拼 dev 后缀取核心三段）`,
            { cause: { code: 'diy2/app-version-base-invalid' } },
        );
    }
    const commit = assertCommit(input.commit, 'formatDevVersion');
    const stamp = assertStamp(input.stamp, 'formatDevVersion');
    const version = `${core}-dev.${stamp}.${commit}${input.dirty ? '.dirty' : ''}`;
    return assertSemver(version, 'formatDevVersion');
}

/**
 * 当前构建身份（version + commit + dirty + stamp）。
 * · 构建产物（有 `__DIY2_APP_VERSION__` 注入）：version 直接取注入值（commit 仍注入了就取注入值），
 *   不再现算 dirty / stamp —— 构建期定死的就是这一份。
 * · 源码直跑（dev）：package.json base + git commit + 工作区脏 + 现在时刻，现算一份。
 */
export async function buildIdentityOf(
    appRoot: string,
    env: NodeJS.ProcessEnv = process.env,
    now: Date = new Date(),
): Promise<BuildIdentity> {
    const commit = await buildCommitOf(appRoot, env);
    if (typeof __DIY2_APP_VERSION__ === 'string') {
        const version = assertSemver(__DIY2_APP_VERSION__, 'define __DIY2_APP_VERSION__');
        // 构建期注入的 dev 版本自带 stamp / dirty 段（形如 0.0.1-dev.<stamp>.<commit>[.dirty]）—— 解析回来展示用
        const m = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)-dev\.(\d{12})\.[0-9a-f]{7,40}(\.dirty)?$/.exec(version);
        return {
            version,
            commit,
            stamp: m?.[1] ?? '',
            dirty: m?.[2] !== undefined,
        };
    }
    const base = await readPackageVersion(appRoot);
    const dirty = await buildDirtyOf(appRoot, env);
    const stamp = buildStampOf(env, now);
    return { version: formatDevVersion({ base, commit, stamp, dirty }), commit, dirty, stamp };
}

/** 当前 app 的构建身份 version（构建注入优先，否则现算 dev 版本） */
export async function appVersionOf(
    appRoot: string,
    env: NodeJS.ProcessEnv = process.env,
    now: Date = new Date(),
): Promise<string> {
    return (await buildIdentityOf(appRoot, env, now)).version;
}
