// version.ts —— app 版本与构建标识（2026-12-19 用户裁：版本是包的核心属性，取不到就是 bug）。
//
// 口径（调研见 journal 2026-12-19 16:10；参考 opencode / pi / deepseek-harness 的惯例）：
//
// · **version = 包（`apps/diy2/package.json`）的 `version`，唯一真源**（合法 semver —— npm 发布规范：
//   registry 按 semver 排序/去重，build metadata `+xxx` 按 semver 规范在 precedence 里被忽略）。
//   构建期 `vite.server.config.ts` 读一次、校验 → `define` 注入 `__DIY2_APP_VERSION__`；
//   源码直跑（dev，没有 define）→ 读同一份 package.json。
//   **读不到 / 不是合法 semver → 当场抛错**（构建失败 / 启动失败）—— 不兜底（旧的 `dev` 已删）。
//
// · **commit 是单独的构建标识**（不混进 version）：构建期 `git rev-parse --short HEAD`
//   （可用环境变量 `DIY2_BUILD_COMMIT` 覆盖）→ 校验 7~40 位小写 hex → `define` 注入
//   `__DIY2_BUILD_COMMIT__`；源码直跑走同一套（env → git）。取不到 / 非法 → 同样抛错。
//
// 用途：`agent_turn_requests.app_version` 记下每条请求当时的 version（花费分析的「我们破坏缓存」
// 告警只认当前 version）；commit 供显示 / 排障（`/api/cost/analysis` 的 `currentCommit`）。

import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

declare const __DIY2_APP_VERSION__: string | undefined;
declare const __DIY2_BUILD_COMMIT__: string | undefined;

const execFileP = promisify(execFile);

/** 合法 semver（含 prerelease / build metadata，与 node-semver 的接受面一致） */
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
/** commit 标识：7~40 位小写十六进制（`git rev-parse --short HEAD` 缺省 7 位） */
const COMMIT_RE = /^[0-9a-f]{7,40}$/;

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

/** 从 `<appRoot>/package.json` 读 version（唯一真源）；读不到 / 非法 → 抛错 */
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
 * 当前 app 的 version：构建注入优先，否则读 `<appRoot>/package.json`（同一真源）。
 * 注入非法 / 读不到 / 非 semver → 抛错（调用方：构建期 vite 失败、运行期启动失败）。
 */
export async function appVersionOf(appRoot: string): Promise<string> {
    if (typeof __DIY2_APP_VERSION__ === 'string') {
        return assertSemver(__DIY2_APP_VERSION__, 'define __DIY2_APP_VERSION__');
    }
    return readPackageVersion(appRoot);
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
