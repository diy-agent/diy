// content-update.ts —— 内容更新的落盘侧：npm tarball 下载 / 校验 / 解包 / 版本目录 / 指针切换。
//
// 目录布局（按数据根分，跟着 --home 走：lab 不会串进生产）：
//   <home>/runtime/current.json         指针：{ version, dir }
//   <home>/runtime/app-<version>/       解出来的内容包（build/prod/{server,web,cli} + package.json + node_modules）
//   <home>/runtime/.staging-...         解包暂存（成功后 rename 成 app-<version>）
//
// 解析顺序（resolveContent）：指针指向的版本存在且完整 → 用它；否则回退到壳自带的内嵌快照
// （安装包 Resources/diy 或仓内 apps/diy）。旧版本目录留一份用于回滚，再老的清理掉。

import { createHash } from 'node:crypto';
import { chmod, cp, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { gunzipSync } from 'node:zlib';

import type { ContentFetch } from './content-update-core';

const POINTER_FILE = 'current.json';
const KEEP_OLD_VERSIONS = 2;
/** 内容包里必须有的两件产物（少一件就当包坏了，不切指针） */
const REQUIRED_FILES = ['build/prod/server/index.mjs', 'build/prod/web/index.html'];

export interface ResolvedContent {
    /** 内容包根目录（含 package.json / build/prod） */
    dir: string;
    version: string;
    source: 'runtime' | 'bundled';
}

export function runtimeRootOf(home: string): string {
    return join(home, 'runtime');
}

export function contentDirOf(home: string, version: string): string {
    return join(runtimeRootOf(home), `app-${version}`);
}

interface Pointer {
    version: string;
    dir: string;
}

async function pathExists(path: string): Promise<boolean> {
    try {
        await stat(path);
        return true;
    } catch {
        return false;
    }
}

async function readPointer(home: string): Promise<Pointer | null> {
    try {
        const raw = await readFile(join(runtimeRootOf(home), POINTER_FILE), 'utf8');
        const value = JSON.parse(raw) as Record<string, unknown>;
        if (typeof value['version'] !== 'string' || value['version'] === '') return null;
        if (typeof value['dir'] !== 'string' || value['dir'] === '') return null;
        return { version: value['version'], dir: value['dir'] };
    } catch {
        return null;
    }
}

async function writePointer(home: string, pointer: Pointer): Promise<void> {
    const root = runtimeRootOf(home);
    await mkdir(root, { recursive: true });
    const target = join(root, POINTER_FILE);
    const tmp = join(root, `.${POINTER_FILE}.tmp-${String(process.pid)}`);
    await writeFile(tmp, `${JSON.stringify(pointer, null, 2)}\n`, 'utf8');
    await rename(tmp, target);
}

/** 内容包版本号：读包内 package.json 的 version；读不到返回 '0.0.0'（不应发生） */
export async function versionOfContentDir(dir: string): Promise<string> {
    try {
        const raw = await readFile(join(dir, 'package.json'), 'utf8');
        const pkg = JSON.parse(raw) as Record<string, unknown>;
        const version = pkg['version'];
        return typeof version === 'string' && version !== '' ? version : '0.0.0';
    } catch {
        return '0.0.0';
    }
}

async function isValidContentDir(dir: string): Promise<boolean> {
    for (const rel of REQUIRED_FILES) {
        if (!(await pathExists(join(dir, rel)))) return false;
    }
    return true;
}

/**
 * 当前生效的内容目录：`<home>/runtime/current.json` 指的那份（校验过完整性）优先；
 * 没有 / 坏了 → 回退到内嵌快照 `bundledDir`。
 */
export async function resolveContent(home: string, bundledDir: string): Promise<ResolvedContent> {
    const pointer = await readPointer(home);
    if (pointer !== null) {
        const dir = join(runtimeRootOf(home), pointer.dir);
        if ((await isValidContentDir(dir)) && (await versionOfContentDir(dir)) === pointer.version) {
            return { dir, version: pointer.version, source: 'runtime' };
        }
    }
    return { dir: bundledDir, version: await versionOfContentDir(bundledDir), source: 'bundled' };
}

// ── tar.gz 解包（npm tarball 是 ustar/gzip；这里只处理普通文件 + 目录 + 长名 / pax）────────────

function cstr(buf: Uint8Array, offset: number, length: number): string {
    const slice = buf.subarray(offset, offset + length);
    const zero = slice.indexOf(0);
    const end = zero < 0 ? slice.length : zero;
    return Buffer.from(slice.subarray(0, end)).toString('utf8');
}

function paxPathOf(data: Uint8Array): string | null {
    const text = Buffer.from(data).toString('utf8');
    for (const line of text.split('\n')) {
        const space = line.indexOf(' ');
        if (space < 0) continue;
        const kv = line.slice(space + 1);
        if (kv.startsWith('path=')) return kv.slice('path='.length);
    }
    return null;
}

/** 安全拼路径：只允许落到 `destDir` 里面（拒绝绝对路径 / `..`） */
function safeJoin(destDir: string, rel: string): string | null {
    const base = resolve(destDir);
    const target = resolve(base, rel);
    if (target !== base && !target.startsWith(base + sep)) return null;
    return target === base ? null : target;
}

/**
 * 把 npm tarball（tar.gz，顶层目录 `package/`）解到 `destDir`。
 * 只写普通文件与目录；符号链接等特殊条目忽略（npm 包里没有必须的）。
 */
export async function extractTarGz(tarGz: Uint8Array, destDir: string): Promise<void> {
    const tar = gunzipSync(tarGz);
    const root = resolve(destDir);
    let offset = 0;
    let longName: string | null = null;
    let paxPath: string | null = null;

    while (offset + 512 <= tar.length) {
        const header = tar.subarray(offset, offset + 512);
        if (header.every((byte) => byte === 0)) break;
        const name = cstr(header, 0, 100);
        const mode = Number.parseInt(cstr(header, 100, 8).trim() || '0', 8);
        const size = Number.parseInt(cstr(header, 124, 12).trim() || '0', 8);
        const type = String.fromCharCode(header[156] ?? 0);
        const prefix = cstr(header, 345, 155);
        const dataStart = offset + 512;

        if (type === 'L') {
            longName = cstr(tar, dataStart, size);
        } else if (type === 'x' || type === 'g') {
            paxPath = paxPathOf(tar.subarray(dataStart, dataStart + size)) ?? paxPath;
        } else {
            const fullName = longName ?? paxPath ?? (prefix !== '' ? `${prefix}/${name}` : name);
            longName = null;
            paxPath = null;
            const rel = fullName.startsWith('package/') ? fullName.slice('package/'.length) : fullName;
            if (rel !== '' && rel !== '.' && !rel.startsWith('/')) {
                const target = safeJoin(root, rel);
                if (target !== null) {
                    if (type === '5') {
                        await mkdir(target, { recursive: true });
                    } else if (type === '0' || type === '\0') {
                        await mkdir(dirname(target), { recursive: true });
                        await writeFile(target, tar.subarray(dataStart, dataStart + size));
                        if (mode > 0) {
                            try {
                                await chmod(target, mode & 0o777);
                            } catch {
                                /* 平台不支持可执行位（Windows）：忽略 */
                            }
                        }
                    }
                }
            }
        }
        offset = dataStart + Math.ceil(size / 512) * 512;
    }
}

/** 校验 SRI 完整性（`sha512-<base64>` / `sha256-…` / `sha1-…`）；不给 integrity 就跳过 */
export function verifyIntegrity(buffer: Uint8Array, integrity: string): void {
    const dash = integrity.indexOf('-');
    if (dash <= 0) throw new Error(`integrity 格式不认识：${integrity}`);
    const algo = integrity.slice(0, dash);
    const expected = integrity.slice(dash + 1);
    if (algo !== 'sha512' && algo !== 'sha256' && algo !== 'sha1') {
        throw new Error(`integrity 算法不支持：${algo}`);
    }
    const got = createHash(algo).update(buffer).digest('base64');
    if (got !== expected) throw new Error('内容包校验不通过（integrity 不匹配）');
}

export interface InstallContentOptions {
    home: string;
    version: string;
    tarballUrl: string;
    integrity?: string;
    /** 壳自带的内容快照目录：拷它的 node_modules（tinypool 等 external）进新版本目录 */
    bundledContentDir: string;
    fetch?: ContentFetch & ((url: string, init?: { signal?: AbortSignal }) => Promise<Response>);
    timeoutMs?: number;
}

/**
 * 下载并安装一个内容版本到 `<home>/runtime/app-<version>/`，成功后切指针（current.json）。
 * 失败不切指针、不留半成品（暂存目录清掉）—— 旧版本继续生效。
 */
export async function installContentVersion(opts: InstallContentOptions): Promise<ResolvedContent> {
    const root = runtimeRootOf(opts.home);
    await mkdir(root, { recursive: true });
    const finalDir = contentDirOf(opts.home, opts.version);
    const staging = join(root, `.staging-${opts.version}-${String(process.pid)}`);
    await rm(staging, { recursive: true, force: true });
    await mkdir(staging, { recursive: true });
    try {
        const fetchImpl = (opts.fetch ?? fetch) as typeof fetch;
        const res = await fetchImpl(opts.tarballUrl, { signal: AbortSignal.timeout(opts.timeoutMs ?? 120_000) });
        if (!res.ok) throw new Error(`下载内容包失败：HTTP ${String(res.status)}（${opts.tarballUrl}）`);
        const buffer = new Uint8Array(await res.arrayBuffer());
        if (opts.integrity !== undefined) verifyIntegrity(buffer, opts.integrity);
        await extractTarGz(buffer, staging);
        for (const rel of REQUIRED_FILES) {
            if (!(await pathExists(join(staging, rel)))) {
                throw new Error(`内容包不完整：缺 ${rel}`);
            }
        }
        // 运行产物唯一的 external（tinypool）在壳的 node_modules 里：照抄进新版本目录
        const bundledModules = join(opts.bundledContentDir, 'node_modules');
        if (await pathExists(bundledModules)) {
            await cp(bundledModules, join(staging, 'node_modules'), { recursive: true });
        }
        await rm(finalDir, { recursive: true, force: true });
        await rename(staging, finalDir);
    } catch (error) {
        await rm(staging, { recursive: true, force: true });
        throw error;
    }
    await writePointer(opts.home, { version: opts.version, dir: `app-${opts.version}` });
    await pruneContentVersions(opts.home, opts.version);
    return { dir: finalDir, version: opts.version, source: 'runtime' };
}

/** 把指针改回 `previous`：内容更新装好后启动失败时回滚（不影响已经下载的版本目录） */
export async function restoreContentPointer(home: string, previous: ResolvedContent): Promise<void> {
    if (previous.source === 'runtime') {
        await writePointer(home, { version: previous.version, dir: `app-${previous.version}` });
    } else {
        await rm(join(runtimeRootOf(home), POINTER_FILE), { force: true });
    }
}

/** 清理很老的版本目录：留 current + 最近 KEEP_OLD_VERSIONS 个（按 mtime） */
async function pruneContentVersions(home: string, currentVersion: string): Promise<void> {
    try {
        const root = runtimeRootOf(home);
        const names = (await readdir(root)).filter((name) => name.startsWith('app-'));
        const others: { name: string; mtime: number }[] = [];
        for (const name of names) {
            if (name === `app-${currentVersion}`) continue;
            try {
                others.push({ name, mtime: (await stat(join(root, name))).mtimeMs });
            } catch {
                /* 并发删了：忽略 */
            }
        }
        others.sort((a, b) => b.mtime - a.mtime);
        for (const item of others.slice(KEEP_OLD_VERSIONS)) {
            await rm(join(root, item.name), { recursive: true, force: true });
        }
        // 残留的暂存目录（以前的半途失败）一并清掉
        for (const name of await readdir(root)) {
            if (name.startsWith('.staging-')) await rm(join(root, name), { recursive: true, force: true });
        }
    } catch {
        /* 清理失败不影响切换结果 */
    }
}
