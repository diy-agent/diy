#!/usr/bin/env node
// scripts/npm-publish-common.mjs — npm 发布的两份脚本（能力包 / app）共用的那一段。
//
// 为什么单拆：`npm-publish.mjs`（能力包，dist/ 产物）与 `npm-publish-app.mjs`（app，build/ 产物）
// 的**产物形态不同**，但「认证 / registry / 临时 userconfig / 内部依赖版本」完全一样：
// 抄两份必然漂移（##478 的教训：发布脚本不在库里，发出去的包就只能靠人记得改）。
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { REPO_ROOT, workspaceDirs } from './workspace-dirs.mjs';

/** 发布目标：官方 registry（本机 ~/.npmrc 常指淘宝镜像，必须显式覆盖） */
export const REGISTRY = 'https://registry.npmjs.org/';

/**
 * 取发布 token：优先环境变量；非交互 shell 不读 ~/.bashrc，故回落到那里
 * （本机约定 token 存 `~/.bashrc` 的 `export NPM_PUBLISH_TOKEN="npm_…"`）。
 */
export function resolveToken() {
    if (process.env.NPM_PUBLISH_TOKEN) return process.env.NPM_PUBLISH_TOKEN;
    const rc = path.join(os.homedir(), '.bashrc');
    if (!existsSync(rc)) return undefined;
    const m = readFileSync(rc, 'utf8').match(/^\s*export\s+NPM_PUBLISH_TOKEN=["']?([^"'\s]+)["']?\s*$/m);
    return m?.[1];
}

/**
 * 发布某个目录（该目录里必须是**发行形态**的 package.json）。
 *
 * `tag` = npm dist-tag（缺省不传 = latest）：实验版传 `exp`，正式版不传。
 * 判据：`latest` 不被实验版指着 —— `npm i pkg` 永远拿正式版，`npm i pkg@exp` 才拿实验版。
 */
export function publishDir(dir, { dryRun = false, tag } = {}) {
    const manifest = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'));
    // 预发布版本（changesets pre 模式 / next）缺省发 `next` —— 不能默默把 latest 打走
    // （`npm publish` 不传 --tag 就指 latest；`0.1.3-next.0` 会把 `npm i pkg` 的人拉去预发布版）。
    const effectiveTag = tag ?? (manifest.version.includes('-') ? 'next' : undefined);
    const shouldTag = !dryRun && effectiveTag !== 'dev' && effectiveTag !== 'canary';
    if (alreadyPublished(manifest.name, manifest.version)) {
        console.log(`= ${manifest.name}@${manifest.version} 已在 registry 上，跳过（npm 不允许重发同版本）`);
        if (shouldTag) tagPublished(manifest);
        return false;
    }
    const token = resolveToken();
    if (!token) {
        throw new Error('未找到 NPM_PUBLISH_TOKEN（环境变量或 ~/.bashrc 的 export NPM_PUBLISH_TOKEN="npm_…"）');
    }
    // 临时 userconfig：① 绕开 ~/.npmrc 里的淘宝镜像 ② token 用 ${VAR} 引用，**不落明文**
    const cfgDir = mkdtempSync(path.join(os.tmpdir(), 'diy-npm-publish-'));
    const userconfig = path.join(cfgDir, '.npmrc');
    writeFileSync(userconfig, `registry=${REGISTRY}\n//registry.npmjs.org/:_authToken=\${NPM_PUBLISH_TOKEN}\n`);
    try {
        const args = ['publish', '--userconfig', userconfig, '--workspaces=false', '--access', 'public'];
        if (effectiveTag) args.push('--tag', effectiveTag);
        if (dryRun) args.push('--dry-run');
        console.log(
            `▶ npm publish（cwd=${path.relative(process.cwd(), dir) || '.'}，registry=${REGISTRY}，tag=${effectiveTag ?? 'latest'}）`,
        );
        execFileSync('npm', args, { cwd: dir, stdio: 'inherit', env: { ...process.env, NPM_PUBLISH_TOKEN: token } });
        console.log(`✓ 发布完成：${manifest.name}@${manifest.version}`);
        if (shouldTag) tagPublished(manifest);
        return true;
    } finally {
        rmSync(cfgDir, { recursive: true, force: true });
    }
}

/**
 * 发布成功后自动打 git tag（changesets 风格 `<包名>@<版本>`，如 `@diy-agent/rpc@0.2.2`）：
 * 已存在就跳过（重跑幂等）；打成功 best-effort `git push origin <tag>`（推不上去就打印手动命令）。
 * 失败只告警，不影响发布结果（npm 那边已经发了）。
 */
export function tagPublished(manifest) {
    const tag = `${manifest.name}@${manifest.version}`;
    try {
        execFileSync('git', ['-C', REPO_ROOT, 'rev-parse', '-q', '--verify', `refs/tags/${tag}`], { stdio: 'ignore' });
        console.log(`· tag 已存在：${tag}`);
        return;
    } catch {
        /* 没这个 tag：下面建 */
    }
    try {
        execFileSync('git', ['-C', REPO_ROOT, 'tag', '-a', tag, '-m', tag], { stdio: 'inherit' });
    } catch {
        console.log(`⚠ 打 tag 失败（${tag}），稍后手动：git tag -a ${tag} -m ${tag}`);
        return;
    }
    try {
        execFileSync('git', ['-C', REPO_ROOT, 'push', 'origin', tag], { stdio: 'ignore' });
        console.log(`✓ 已打 tag 并推送：${tag}`);
    } catch {
        console.log(`✓ 已打 tag：${tag}（没推上去 —— 稍后手动：git push origin ${tag}）`);
    }
}

/** registry 上已有这个版本？（发布要可重复跑：部分失败后重跑不该被「版本已存在」卡住） */
function alreadyPublished(name, version) {
    try {
        const out = execFileSync('npm', ['view', `${name}@${version}`, 'version', '--registry', REGISTRY], {
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore'],
        });
        return out.trim() === version;
    } catch {
        return false;
    }
}

/**
 * 发行版本覆盖（dev 测试包等预发布用）：env `DIY_PUBLISH_VERSION_OVERRIDES` = JSON 对象（包名 → 版本）。
 * 只影响发行物：仓内 package.json 不改；内部依赖范围按覆盖后的版本重写（`^<覆盖版本>`）。
 * @returns {Map<string, string>} 包名 → 覆盖版本
 */
export function loadVersionOverrides(raw = process.env.DIY_PUBLISH_VERSION_OVERRIDES) {
    if (!raw) return new Map();
    const obj = JSON.parse(raw);
    return new Map(Object.entries(obj));
}

/** 把版本覆盖套进 workspacePackages 的结果（只改仓内确实存在的包） */
export function overrideVersions(versions, overrides) {
    for (const [name, version] of overrides ?? []) {
        const local = versions.get(name);
        if (local) versions.set(name, { ...local, version });
    }
    return versions;
}

/** 仓内所有 workspace 包：包名 → { version, dir }（pkgs.ts/** 与 apps/*） */
export function workspacePackages(root) {
    const out = new Map();
    for (const dir of workspaceDirs(root)) {
        const file = path.join(root, dir, 'package.json');
        try {
            const pkg = JSON.parse(readFileSync(file, 'utf8'));
            if (pkg.name) out.set(pkg.name, { version: pkg.version, dir: path.join(root, dir) });
        } catch {
            // 坏 package.json 不归本脚本管（check 会红）
        }
    }
    return out;
}

/**
 * 仓内依赖写的是 `*` / `workspace:*`（npm workspaces 约定），**发行物不能这么写**：
 * 用户装到的是 registry 里的真版本，`*` 等于「随便哪个版本」，2026-10-30 就撞过这个坑
 * （chat-page@0.1.0 依赖 `@diy-agent/ui: ^0.1.0`，而 ui 早就是 0.2.0 ⇒ 装回旧版）。
 * 这里统一改写成 `^<仓内版本>`。
 */
export function resolveInternalDeps(deps, versions) {
    if (!deps) return deps;
    const out = {};
    for (const [name, range] of Object.entries(deps)) {
        if (!name.startsWith('@diy-agent/')) {
            out[name] = range;
            continue;
        }
        const local = versions.get(name);
        if (!local) {
            throw new Error(`依赖 ${name} 在仓内找不到对应 workspace 包 —— 发行物会装到不存在的版本`);
        }
        const wildcard = range === '*' || range === 'workspace:*' || range === 'latest';
        if (!wildcard && range !== `^${local.version}` && range !== local.version) {
            console.log(`  · ${name}: 仓内写的是 ${range}，按仓内版本改成 ^${local.version}`);
        }
        // 预发布版本（dev / next 等含 `-`）必须精确 pin：`^0.0.4-dev.x` 包含更高的正式版 0.0.4，
        // 安装时会挑到正式版而不是预发布版
        out[name] = local.version.includes('-') ? local.version : `^${local.version}`;
    }
    return out;
}

/** 发行版 package.json 的公共字段（按需覆盖 main / exports / files / bin） */
export const PASSTHROUGH = [
    'name',
    'version',
    'description',
    'keywords',
    'license',
    'repository',
    'homepage',
    'bugs',
    'author',
    'type',
    'engines',
    'sideEffects',
];

/** 生成发行版 package.json 对象（调用方再补 main / exports / files / bin） */
export function releaseManifest(pkg, versions) {
    const out = {};
    for (const key of PASSTHROUGH) {
        if (pkg[key] !== undefined) out[key] = pkg[key];
    }
    out.type = pkg.type ?? 'module';
    if (pkg.private === true) console.log('  · 仓内 private:true 已剥离（发行物必须可发布）');
    for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
        if (pkg[field]) out[field] = resolveInternalDeps(pkg[field], versions);
    }
    out.publishConfig = { registry: REGISTRY, access: 'public' };
    return out;
}
