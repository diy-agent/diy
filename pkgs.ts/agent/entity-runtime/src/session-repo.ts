// session-repo.ts —— 会话自己的 git 仓（#134 实验）：主仓 + 当前批仓，目录树进 vars。
//
// 用户 2026-12-18 定：
//   · 会话目录（任务目录 `tasks/<日期>/<id>`）下建自己的 git 仓：一个**主仓**（公共信息 /
//     脚本 / 计划）＋**每需求批次一个批仓**（当前工作仓，跟着 active 批走）；
//   · 两个仓**全树文件名**进上下文（`vars.mounts['repo:main']` / `vars.mounts['repo:batch-<号>']`）：
//     只列目录结构不列正文；`.gitignore` 就是过滤器（被忽略的不入列，`.gitignore` 自身正文随值给出）；
//   · **不改 system**：走 mounts 的既有动态单元通道（按 key 拆，变谁只发谁那条增量）；
//   · 轮边界自动 `add -A && commit --no-gpg-sign`（系统做，不靠模型记得）。
//     ⚠️ 全局硬规则要求 git 操作 GPG 签名（否则弹 pinentry 卡死）—— 会话仓是**自动存档**、
//     无用户交互，所以这里显式 `--no-gpg-sign` + 仓内自带 user.name/email，不依赖全局 git 配置。
//
// 为什么用 `git ls-files --cached --others --exclude-standard`：
//   · 白名单语义（嵌套 .gitignore / 否定规则 / 哪类没跟踪）全交给 git 自己判，别手写匹配；
//   · 带上 `--others`：刚写、还没 commit 的文件也看得见（否则要等轮边界 commit 才现身）；
//   · 带上 `--exclude-standard`：被 .gitignore 忽略的不入列（= 上下文的过滤器）。
//   已删但还没 commit 的 index 条目要按磁盘存在性再筛一遍，否则列表里会留着已删的路径。

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { MountLayer } from '@diy-agent/context';

import { watchedValue } from './watch-cache';

/** mount 命名空间：`repo:<key>` */
export const REPO_NAMESPACE = 'repo';
/** 主仓 / 会话公共信息 */
export const REPO_MAIN_KEY = 'main';
/** 批仓 key 前缀：`batch-<批号>` */
export const REPO_BATCH_PREFIX = 'batch-';
/** 目录树最多列多少条（超了给一句人话，不无限涨 token） */
export const SESSION_REPO_MAX_FILES = 200;

/** 默认 .gitignore：会话仓里不放的东西（依赖 / 大二进制 / 噪声）→ 不进树、不进上下文 */
export const DEFAULT_IGNORE = [
    '# 会话仓默认忽略：依赖 / 大文件 / 噪声（被忽略的文件不进上下文目录树）',
    'node_modules/',
    'dist/',
    '*.log',
    '*.tmp',
    '*.zip',
    '*.tar.gz',
    '*.png',
    '*.jpg',
    '*.jpeg',
    '*.gif',
    '*.mp4',
    '.DS_Store',
    '',
].join('\n');

/** 批号 → 仓 key（`batch-1`） */
export function repoBatchKey(batchId: string): string {
    return `${REPO_BATCH_PREFIX}${batchId}`;
}

/** 仓 key → 挂载 id（`repo:main` / `repo:batch-1`） */
export function repoMountId(key: string): string {
    return `${REPO_NAMESPACE}:${key}`;
}

/** 一个会话仓在上下文里的值（`vars.mounts['repo:<key>']`） */
export interface SessionRepoValue {
    /** 仓的绝对路径（读 / 写文件、git 命令都拿它） */
    readonly dir: string;
    /** 全树文件名（相对路径，排序；不含 .git 与 .gitignore 忽略项） */
    readonly files: string[];
    /** 超出上限没列全时的一句人话 */
    readonly more?: string;
    /** `.gitignore` 正文（过滤器口径：被忽略的文件不入列） */
    readonly ignore?: string;
}

function git(cwd: string, args: readonly string[]): string {
    return execFileSync('git', ['-C', cwd, ...args], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 10_000,
    });
}

/** 建仓（幂等）：`.git` 没有就 init + 写默认 .gitignore + 带内建身份；失败返回 false（不该让会话起不来） */
export function ensureSessionRepo(dir: string): boolean {
    try {
        mkdirSync(dir, { recursive: true });
        if (!existsSync(join(dir, '.git'))) {
            git(dir, ['init', '-q', '-b', 'main']);
            // 仓内自带的提交身份：自动 commit 不该依赖本机全局 git 配置
            git(dir, ['config', 'user.name', 'diy2-session']);
            git(dir, ['config', 'user.email', 'session@diy2.local']);
        }
        if (!existsSync(join(dir, '.gitignore'))) writeFileSync(join(dir, '.gitignore'), DEFAULT_IGNORE, 'utf8');
        return true;
    } catch {
        return false;
    }
}

/** 仓里该进上下文的文件：git 的「跟踪 + 未跟踪未忽略」口径，按磁盘存在性筛掉已删未提交项 */
export function listSessionRepoFiles(dir: string): string[] {
    try {
        const out = git(dir, ['ls-files', '--cached', '--others', '--exclude-standard', '-z']);
        return out
            .split('\0')
            .filter((path) => path !== '' && existsSync(join(dir, path)))
            .sort();
    } catch {
        return [];
    }
}

/** 一棵树的上下文值（不存在返回 undefined = 该挂载项此刻不投） */
export function sessionRepoValueOf(dir: string): SessionRepoValue | undefined {
    if (!existsSync(dir)) return undefined;
    const all = listSessionRepoFiles(dir);
    const files = all.slice(0, SESSION_REPO_MAX_FILES);
    let ignore = '';
    try {
        ignore = readFileSync(join(dir, '.gitignore'), 'utf8').trim();
    } catch {
        /* 没 .gitignore 就只是不给 ignore 字段 */
    }
    return {
        dir,
        files,
        ...(all.length > files.length ? { more: `还有 ${all.length - files.length} 个没列出（上限 ${SESSION_REPO_MAX_FILES}）` } : {}),
        ...(ignore === '' ? {} : { ignore }),
    };
}

export interface RepoCommitResult {
    readonly ok: boolean;
    readonly committed: boolean;
    readonly reason?: string;
}

/** 把仓里所有改动存档成一个 commit（没改动 = ok + committed:false；绝不抛） */
export function commitSessionRepo(dir: string, message: string): RepoCommitResult {
    if (!existsSync(join(dir, '.git'))) return { ok: true, committed: false };
    try {
        git(dir, ['add', '-A']);
        if (git(dir, ['status', '--porcelain']).trim() === '') return { ok: true, committed: false };
        git(dir, ['commit', '--no-gpg-sign', '--no-verify', '-q', '-m', message]);
        return { ok: true, committed: true };
    } catch (cause) {
        return { ok: false, committed: false, reason: cause instanceof Error ? cause.message : String(cause) };
    }
}

export interface RepoTreeSnapshot {
    readonly key: string;
    readonly value: SessionRepoValue | undefined;
}

export interface SessionRepoNamespaceOptions {
    /** 会话仓根（`<任务目录>/repo` 或回落目录） */
    readonly base: string;
    /** 此刻该有哪几个仓（main + 当前批仓）；每次 list 现算 */
    readonly keys: () => readonly string[];
}

/**
 * 注册 `repo` 命名空间：每个仓（key）一项，值是 `SessionRepoValue`。
 *
 * 可挂项随 `keys()` 现算 —— 换批之后 `batch-1` 消失、`batch-2` 出现；
 * 值用 watchedValue 按目录缓存（fs.watch 事件 → 重算 → 走 mounts 的增量单元）。
 */
export function registerRepoNamespace(layer: MountLayer, opts: SessionRepoNamespaceOptions): () => void {
    const valueOf = (key: string): SessionRepoValue | undefined => {
        const dir = join(opts.base, key);
        const read = watchedValue(`session-repo:${dir}`, [dir], () => sessionRepoValueOf(dir), { recursive: true });
        return read();
    };
    return layer.register(REPO_NAMESPACE, {
        desc: '会话自己的 git 仓：目录全树（只列文件名；.gitignore 是过滤器）。main = 会话公共仓，batch-<号> = 当前批工作仓',
        entries: () =>
            opts.keys().map((key) => ({
                key,
                desc: key === REPO_MAIN_KEY ? '会话主仓（公共信息 / 脚本 / 计划）' : `批 ${key.slice(REPO_BATCH_PREFIX.length)} 的工作仓`,
                read: () => valueOf(key),
            })),
    });
}
