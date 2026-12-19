// version.ts —— **当前运行的 app 版本**（2026-12-19 用户：bug 提示要有版本概念，升级后要收敛）。
//
// 口径（一个字符串，可直接显示/比较）：
//   `<package.json version>+<git 短 commit>` —— 如 `0.0.1+78b2650`；
//   读不到 git（发布形态的安装目录没有 .git）时就只有 `<version>`。
//   发布 / 构建产物走 vite 构建期 `define` 注入的 `__DIY2_APP_VERSION__`；
//   dev（tsx 直跑 src）没有注入 ⇒ 现场算一次（package.json + git rev-parse）。
//
// 用途：`agent_turn_requests.app_version` 记下每条请求当时的版本；花费分析的
// 「我们破坏缓存（bug）」告警只认**当前版本**（旧版本的 bug 不再持续提示）。
// 比的是字符串相等 —— 版本变了 = 换了一个构建，不需要「新旧」排序。

import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

declare const __DIY2_APP_VERSION__: string | undefined;

const execFileP = promisify(execFile);
const cache = new Map<string, string>();

async function resolveVersion(appRoot: string): Promise<string> {
    if (typeof __DIY2_APP_VERSION__ === 'string' && __DIY2_APP_VERSION__ !== '') return __DIY2_APP_VERSION__;
    let pkgVersion = '';
    try {
        const pkg = JSON.parse(await readFile(join(appRoot, 'package.json'), 'utf8')) as { version?: string };
        pkgVersion = typeof pkg.version === 'string' ? pkg.version : '';
    } catch {
        /* 读不到 package.json：按 dev */
    }
    let sha = '';
    try {
        const out = await execFileP('git', ['rev-parse', '--short', 'HEAD'], { cwd: appRoot });
        sha = String(out.stdout).trim();
    } catch {
        /* 没有 .git（发布形态）：只剩 package version */
    }
    const out = sha === '' ? pkgVersion : `${pkgVersion}+${sha}`;
    return out === '' ? 'dev' : out;
}

/** 这个 appRoot 对应的版本串（同一进程内缓存；解析不到 version 时退 `dev`） */
export async function appVersionOf(appRoot: string): Promise<string> {
    const cached = cache.get(appRoot);
    if (cached !== undefined) return cached;
    const out = await resolveVersion(appRoot);
    cache.set(appRoot, out);
    return out;
}

/** 构建期用同一套算法算版本（vite 配置里 define 注入用） */
export async function computeBuildAppVersion(appRoot: string): Promise<string> {
    return resolveVersion(appRoot);
}
