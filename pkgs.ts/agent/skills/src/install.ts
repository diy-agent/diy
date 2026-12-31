// install.ts —— 内置 skill 自动安装 / 版本同步到 `<diyhome>/.agents/skills/`（Work #325 u2）。
//
// ── 为什么要有这一层（2026-12-31 用户口径）──
//   · 规则类文本从 system 上下文抽出来，做成随包发布的内置 skill（`diy-agent-*`），
//     安装到用户数据根下固定目录 `<diyhome>/.agents/skills/`（宿主机把它当 custom 技能目录扫）。
//   · 用户可随时改那份文件（改得动），但**下一版更新会覆盖回去** —— 内置规则的真源在包里，
//     不在用户目录；用户想长期定制就另起一个不同名的技能（chain / global 层优先级更高，能盖过它）。
//   · 工具类 skills（`@diy-agent/skills` 的 bundled 目录 + app 自己的 `<appRoot>/skills`）
//     也走同一份安装：用户目录里有一份可读的副本。
//
// ── Windows 文件锁（用户口径第 6 条）──
//   覆盖已存在文件时直接 rename 在 Windows 上会被占用（杀毒 / 索引 / 打开中的句柄）挡成
//   EPERM / EBUSY / EACCES。所以：同目录 tmp → rename 重试（退避）→ 仍失败再「删目标 + 换名」，
//   保证不因为旧文件被占用就整次更新失败。写内容相同则跳过（不惊动文件锁、不改 mtime）。
//
// 零依赖（本包定位纯 IO）：不引 @diy-agent/tools 的原子写原语，自己实现这一份带重试的覆盖写。

import { randomBytes } from 'node:crypto';
import {
    existsSync,
    mkdirSync,
    readFileSync,
    readdirSync,
    renameSync,
    rmSync,
    statSync,
    writeFileSync,
    type Dirent,
} from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';

/** 安装目标：`<home>/.agents/skills`（diy 宿主把它加进 custom 技能目录） */
export function diyInstalledSkillsDir(home: string): string {
    return join(home, '.agents', 'skills');
}

/** 安装清单（记上一版装了哪些技能目录；用来删掉新版本已移除的旧内置技能） */
export function installManifestPath(home: string): string {
    return join(home, '.agents', '.diy-installed-skills.json');
}

/** 单次覆盖写重试次数 / 退避（毫秒）—— 纯内部调优 */
// default-params-ok: 覆盖写重试退避（纯内部调优）
const REPLACE_ATTEMPTS = 5;
// default-params-ok: 覆盖写重试退避（纯内部调优）
const REPLACE_RETRY_DELAY_MS = 25;

/** 可被文件锁挡住的错误码（Windows 上最常见 EPERM / EBUSY / EACCES） */
const RETRYABLE_CODES = new Set(['EPERM', 'EBUSY', 'EACCES', 'EEXIST', 'ENOTEMPTY']);

// 函数签名写成窄的内联类型（不用 `typeof readdirSync` 这类重载整体：会退化成
// `Dirent<NonSharedBuffer>`，把 path 当 Buffer）。
export interface InstallDeps {
    readonly mkdirSync: (path: string, options: { recursive?: boolean }) => unknown;
    readonly writeFileSync: (path: string, data: Uint8Array) => void;
    readonly readFileBytes: (path: string) => Buffer;
    readonly readFileText: (path: string, encoding: 'utf-8') => string;
    readonly readdirSync: (path: string, options: { withFileTypes: true }) => Dirent[];
    readonly renameSync: (from: string, to: string) => void;
    readonly rmSync: (path: string, options?: { force?: boolean; recursive?: boolean }) => void;
    readonly statSync: (path: string) => { isDirectory(): boolean };
    readonly existsSync: (path: string) => boolean;
    /** 重试前等待（测试注入即时返回） */
    readonly sleep: (ms: number) => Promise<void>;
}

const REAL_DEPS: InstallDeps = {
    mkdirSync: (path, options) => mkdirSync(path, options),
    writeFileSync: (path, data) => writeFileSync(path, data),
    readFileBytes: (path) => readFileSync(path),
    readFileText: (path, encoding) => readFileSync(path, encoding),
    readdirSync: (path, options) => readdirSync(path, options),
    renameSync: (from, to) => renameSync(from, to),
    rmSync: (path, options) => rmSync(path, options),
    statSync: (path) => statSync(path),
    existsSync: (path) => existsSync(path),
    sleep: (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms)),
};

export interface InstallBundledSkillsOptions {
    /** diy 数据根（必传：不允许默默落到生产 `~/.diy`） */
    readonly home: string;
    /**
     * 源目录（**已经是 skills 目录本身**，如 `bundledSkillsDir()` / `<appRoot>/skills`）。
     * 靠前的先胜（同相对路径以先出现的为准）；目录不存在就跳过。
     */
    readonly roots: readonly string[];
    /** 当前 app 版本（写进清单，便于人看是哪个版本装的） */
    readonly version: string;
    /** 取当前时刻（清单用；缺省 Date.now） */
    readonly now?: () => number;
    /** 测试注入（缺省真 fs）；只用于故障注入（Windows 文件锁重试） */
    readonly deps?: Partial<InstallDeps>;
}

export interface InstallBundledSkillsResult {
    /** 安装目标目录 */
    readonly dir: string;
    /** 本次安装（含更新）的技能相对目录 */
    readonly installed: readonly string[];
    /** 内容真改过的技能相对目录（二次同步覆盖了用户改动 / 新版本改了内容） */
    readonly updated: readonly string[];
    /** 内容本来一致、没动的技能相对目录 */
    readonly unchanged: readonly string[];
    /** 新版本已移除、从用户目录删掉的旧内置技能相对目录 */
    readonly removed: readonly string[];
}

interface SourceSkill {
    /** 相对源根的 posix 路径（如 `diy-agent-a2ui` 或 `diy/a2ui`） */
    readonly relDir: string;
    /** 源技能目录绝对路径 */
    readonly srcDir: string;
}

/** 目录里有 SKILL.md 就是一个技能（不再往下钻）；跳过点目录与 node_modules，限深 6 层 */
const MAX_SCAN_DEPTH = 6;

function collectSkillDirs(root: string, deps: InstallDeps): SourceSkill[] {
    if (!deps.existsSync(root) || !deps.statSync(root).isDirectory()) return [];
    const out: SourceSkill[] = [];
    const walk = (dir: string, rel: string, depth: number): void => {
        let entries: Dirent[];
        try {
            entries = deps.readdirSync(dir, { withFileTypes: true });
        } catch {
            return;
        }
        for (const entry of entries) {
            if (!entry.isDirectory()) continue;
            if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
            const full = join(dir, entry.name);
            const childRel = rel === '' ? entry.name : `${rel}/${entry.name}`;
            if (deps.existsSync(join(full, 'SKILL.md'))) {
                out.push({ relDir: childRel, srcDir: full });
                continue;
            }
            if (depth + 1 < MAX_SCAN_DEPTH) walk(full, childRel, depth + 1);
        }
    };
    walk(root, '', 0);
    return out;
}

/** 列目录下的全部文件（相对路径，posix 分隔） */
function listFiles(dir: string, deps: InstallDeps, rel = ''): string[] {
    const out: string[] = [];
    let entries: Dirent[];
    try {
        entries = deps.readdirSync(dir, { withFileTypes: true });
    } catch {
        return out;
    }
    for (const entry of entries) {
        const childRel = rel === '' ? entry.name : `${rel}/${entry.name}`;
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
            out.push(...listFiles(full, deps, childRel));
        } else if (entry.isFile()) {
            out.push(childRel);
        }
    }
    return out;
}

/** 把源目录的文件镜像到目标目录：内容不同才覆盖；源里已删的文件在目标侧也删掉 */
async function mirrorDir(
    srcDir: string,
    dstDir: string,
    deps: InstallDeps,
): Promise<{ changed: boolean }> {
    const files = listFiles(srcDir, deps);
    let changed = false;
    for (const rel of files) {
        const src = join(srcDir, ...rel.split('/'));
        const dst = join(dstDir, ...rel.split('/'));
        const content = deps.readFileBytes(src);
        if (deps.existsSync(dst)) {
            try {
                if (deps.readFileBytes(dst).equals(content)) continue;
            } catch {
                /* 读不了就当不同，往下覆盖 */
            }
        }
        await replaceFile(dst, content, deps);
        changed = true;
    }
    // 删掉目标侧多出来的文件（新版本删了文件 / 旧版本遗留）：只删文件，不删未知目录
    const wanted = new Set(files);
    for (const rel of listFiles(dstDir, deps)) {
        if (wanted.has(rel)) continue;
        try {
            deps.rmSync(join(dstDir, ...rel.split('/')), { force: true });
            changed = true;
        } catch {
            /* 删不掉不阻断安装（下次再清） */
        }
    }
    return { changed };
}

function isRetryable(error: unknown): boolean {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return code !== undefined && RETRYABLE_CODES.has(code);
}

/**
 * 原子覆盖写（Windows 文件锁友好）：
 *   · 同目录 tmp 写好后 rename（POSIX 原子；目标不会出现半截）；
 *   · rename 遇 EPERM / EBUSY / EACCES 等 → 退避重试；
 *   · 重试仍不行 → 删目标再 rename（旧文件被占着不放时，先删掉它能解除）；
 *   · 全部失败才上抛（并清掉自己的 tmp）。
 */
async function replaceFile(dst: string, content: Uint8Array, deps: InstallDeps): Promise<void> {
    const tmp = join(
        dirname(dst),
        `${basename(dst)}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`,
    );
    deps.mkdirSync(dirname(dst), { recursive: true });
    deps.writeFileSync(tmp, content);
    let lastError: unknown;
    try {
        for (let attempt = 0; attempt < REPLACE_ATTEMPTS; attempt += 1) {
            try {
                deps.renameSync(tmp, dst);
                return;
            } catch (error) {
                lastError = error;
                if (!isRetryable(error)) throw error;
                if (attempt < REPLACE_ATTEMPTS - 1) {
                    await deps.sleep(REPLACE_RETRY_DELAY_MS * (attempt + 1));
                }
            }
        }
        // 兜底：删掉占用中的旧文件再换名（Windows 上删文件有时比 rename 容易过）
        try {
            deps.rmSync(dst, { force: true });
            deps.renameSync(tmp, dst);
            return;
        } catch (error) {
            lastError = error;
            throw error;
        }
    } catch (error) {
        try {
            deps.rmSync(tmp, { force: true });
        } catch {
            /* 清理失败不掩盖原错误 */
        }
        throw lastError ?? error;
    }
}

interface InstallManifest {
    readonly version: string;
    readonly installed: readonly string[];
    readonly at: number;
}

function readManifest(home: string, deps: InstallDeps): InstallManifest | undefined {
    try {
        const raw = JSON.parse(deps.readFileText(installManifestPath(home), 'utf-8')) as unknown;
        if (raw === null || typeof raw !== 'object') return undefined;
        const doc = raw as { version?: unknown; installed?: unknown; at?: unknown };
        if (!Array.isArray(doc.installed)) return undefined;
        return {
            version: typeof doc.version === 'string' ? doc.version : '',
            installed: doc.installed.filter((item): item is string => typeof item === 'string'),
            at: typeof doc.at === 'number' ? doc.at : 0,
        };
    } catch {
        return undefined;
    }
}

/**
 * 把内置技能同步到 `<home>/.agents/skills/`。
 *
 * 幂等：内容相同不重写；内容不同（新版本改了 / 用户改过）一律覆盖回源内容；
 * 上一版装过、这一版没有的技能目录会被删掉。
 */
export async function installBundledSkills(
    opts: InstallBundledSkillsOptions,
): Promise<InstallBundledSkillsResult> {
    const home = resolve(opts.home);
    const deps: InstallDeps = { ...REAL_DEPS, ...opts.deps };
    const targetRoot = diyInstalledSkillsDir(home);

    // 收集源技能：靠前的根先胜（同相对路径不同名不会撞；撞了以先出现的为准）
    const sources = new Map<string, SourceSkill>();
    for (const root of opts.roots) {
        for (const skill of collectSkillDirs(resolve(root), deps)) {
            if (!sources.has(skill.relDir)) sources.set(skill.relDir, skill);
        }
    }

    const previous = readManifest(home, deps);
    const installed: string[] = [];
    const updated: string[] = [];
    const unchanged: string[] = [];
    for (const [relDir, skill] of sources) {
        const dstDir = join(targetRoot, ...relDir.split('/'));
        const { changed } = await mirrorDir(skill.srcDir, dstDir, deps);
        installed.push(relDir);
        if (changed) updated.push(relDir);
        else unchanged.push(relDir);
    }
    // 清掉上一版有、这一版没有的内置技能目录
    const removed: string[] = [];
    const current = new Set(installed);
    for (const relDir of previous?.installed ?? []) {
        if (current.has(relDir)) continue;
        try {
            deps.rmSync(join(targetRoot, ...relDir.split('/')), { recursive: true, force: true });
            removed.push(relDir);
        } catch {
            /* 删不掉不阻断安装 */
        }
    }
    installed.sort();
    updated.sort();
    unchanged.sort();
    removed.sort();

    const manifest: InstallManifest = {
        version: opts.version,
        installed,
        at: (opts.now ?? Date.now)(),
    };
    await replaceFile(
        installManifestPath(home),
        new TextEncoder().encode(`${JSON.stringify(manifest, null, 2)}\n`),
        deps,
    );
    return { dir: targetRoot, installed, updated, unchanged, removed };
}

/** 路径是否在某个父目录下（相对路径的 separators 归一；导出给测试 / 诊断用） */
export function isInsideDir(parent: string, child: string): boolean {
    const rel = relative(resolve(parent), resolve(child));
    return rel !== '' && !rel.startsWith('..') && !rel.startsWith(sep);
}
