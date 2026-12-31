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

import { parseIntegrity, type ContentFetch } from './content-update-core';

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

const PRIVATE_FILE_MODE = 0o600;
const PRIVATE_DIR_MODE = 0o700;

async function writePointer(home: string, pointer: Pointer): Promise<void> {
    const root = runtimeRootOf(home);
    await mkdir(root, { recursive: true, mode: PRIVATE_DIR_MODE });
    const target = join(root, POINTER_FILE);
    const tmp = join(root, `.${POINTER_FILE}.tmp-${String(process.pid)}`);
    await writeFile(tmp, `${JSON.stringify(pointer, null, 2)}\n`, { encoding: 'utf8', mode: PRIVATE_FILE_MODE });
    try {
        await chmod(tmp, PRIVATE_FILE_MODE);
    } catch {
        /* Windows 等不支持 POSIX 权限位：忽略 */
    }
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

// ── tar.gz 解包（npm tarball 是 ustar/gzip；只接受普通文件 + 目录 + pax / GNU 长名）────────────
//
// 安全边界（fail closed：异常 / 恶意包整个拒绝，不静默跳过、不写到 dest 外）：
//   · 只认 type '0' / '\0'（普通文件）、'5'（目录），以及元数据头 'L'（GNU 长名）/ 'x'（pax 本条目）/
//     'g'（pax global header，只校验语法、显式忽略，不污染后续 path / size）；
//   · symlink（'2'）、hardlink（'1'）与其他特殊类型（char/block/fifo 等）一律拒绝整包；
//   · 重复条目、截断 tar、非法头 / 校验和不符、超长路径、超过单文件 / 总量 / 条目数上限 → 拒绝；
//   · pax 的 `path` / `size` 作用于紧随其后的一个条目；其它 pax 字段忽略；
//   · 权限只留属主（0o700）：去掉 setuid/setgid/sticky 与组/其它位，保留属主可执行位；
//     没写 mode 的也建 0600（umask 下新建会是 0644）；内容包是要被执行的代码，只给属主。

export const MAX_TAR_ENTRIES = 20_000;
export const MAX_TAR_PATH_BYTES = 1024;
export const MAX_TAR_FILE_BYTES = 256 * 1024 * 1024;
export const MAX_TAR_TOTAL_BYTES = 1024 * 1024 * 1024;

export interface ExtractLimits {
    maxEntries: number;
    maxPathBytes: number;
    maxFileBytes: number;
    maxTotalBytes: number;
}

const DEFAULT_LIMITS: ExtractLimits = {
    maxEntries: MAX_TAR_ENTRIES,
    maxPathBytes: MAX_TAR_PATH_BYTES,
    maxFileBytes: MAX_TAR_FILE_BYTES,
    maxTotalBytes: MAX_TAR_TOTAL_BYTES,
};

function cstr(buf: Uint8Array, offset: number, length: number): string {
    const slice = buf.subarray(offset, offset + length);
    const zero = slice.indexOf(0);
    const end = zero < 0 ? slice.length : zero;
    return Buffer.from(slice.subarray(0, end)).toString('utf8');
}

function octalField(buf: Uint8Array, offset: number, length: number, field: string): number {
    const text = cstr(buf, offset, length).trim();
    if (text === '') return 0;
    if (!/^[0-7]+$/.test(text)) throw new Error(`tar 头 ${field} 不是八进制：${text}`);
    const value = Number.parseInt(text, 8);
    if (!Number.isSafeInteger(value) || value < 0) throw new Error(`tar 头 ${field} 数值非法：${text}`);
    return value;
}

/** ustar 头校验和（同时接受无符号 / 有符号两种求和口径）；不符 = 损坏或截断 */
function verifyHeaderChecksum(header: Buffer): void {
    const expected = octalField(header, 148, 8, 'checksum');
    let unsigned = 0;
    let signed = 0;
    for (let i = 0; i < 512; i += 1) {
        const byte = i >= 148 && i < 156 ? 32 : (header[i] ?? 0);
        unsigned += byte;
        signed += byte > 127 ? byte - 256 : byte;
    }
    if (expected !== unsigned && expected !== signed) {
        throw new Error('tar 头校验和不匹配（包损坏或被截断）');
    }
}

/** 解析 pax 扩展头（`<len> <key>=<value>\n` 重复）；语法不对直接抛错 */
function paxFieldsOf(data: Uint8Array, kind: 'x' | 'g'): Record<string, string> {
    const fields: Record<string, string> = {};
    const buf = Buffer.from(data);
    let offset = 0;
    while (offset < buf.length) {
        const space = buf.indexOf(0x20, offset);
        if (space < 0) throw new Error(`pax ${kind} 头格式不对（缺长度分隔）`);
        const lenText = buf.subarray(offset, space).toString('utf8');
        if (!/^\d+$/.test(lenText)) throw new Error(`pax ${kind} 头长度不合法：${lenText}`);
        const len = Number.parseInt(lenText, 10);
        if (len <= 0 || offset + len > buf.length) throw new Error(`pax ${kind} 头越界或截断`);
        const record = buf.subarray(offset, offset + len).toString('utf8');
        const body = record.slice(space - offset + 1);
        if (!body.endsWith('\n')) throw new Error(`pax ${kind} 头记录缺换行`);
        const line = body.slice(0, -1);
        const eq = line.indexOf('=');
        if (eq > 0) fields[line.slice(0, eq)] = line.slice(eq + 1);
        offset += len;
    }
    return fields;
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
 * 只写普通文件与目录；symlink / hardlink / 特殊类型 / 重复 / 超限 / 截断一律拒绝整包。
 */
export async function extractTarGz(
    tarGz: Uint8Array,
    destDir: string,
    limits: Partial<ExtractLimits> = {},
): Promise<void> {
    const L: ExtractLimits = { ...DEFAULT_LIMITS, ...limits };
    let tar: Buffer;
    try {
        tar = gunzipSync(tarGz, { maxOutputLength: L.maxTotalBytes });
    } catch (error) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        if (
            code === 'ERR_BUFFER_TOO_LARGE' ||
            /larger than|maxOutputLength/i.test(error instanceof Error ? error.message : '')
        ) {
            throw new Error(`内容包解压后超过上限（${L.maxTotalBytes} 字节）—— 拒绝 tar bomb`);
        }
        throw error;
    }
    const root = resolve(destDir);
    const seen = new Set<string>();
    let offset = 0;
    let longName: string | null = null;
    let paxPath: string | null = null;
    let paxSize: number | null = null;
    let entryCount = 0;
    let totalBytes = 0;

    while (offset + 512 <= tar.length) {
        const header = tar.subarray(offset, offset + 512);
        if (header.every((byte) => byte === 0)) break;
        verifyHeaderChecksum(header);
        const name = cstr(header, 0, 100);
        const mode = octalField(header, 100, 8, 'mode');
        const headerSize = octalField(header, 124, 12, 'size');
        const typeByte = header[156] ?? 0;
        const type = typeByte === 0 ? '\0' : String.fromCharCode(typeByte);
        const prefix = cstr(header, 345, 155);
        const dataStart = offset + 512;

        const size = type === 'L' || type === 'x' || type === 'g' ? headerSize : (paxSize ?? headerSize);
        if (size < 0 || dataStart + size > tar.length) {
            throw new Error(`tar 截断：条目 ${name || '(unnamed)'} 的数据超出包长度`);
        }

        if (type === 'L' || type === 'K') {
            if (type === 'K') throw new Error('tar 含不支持的 longlink 元数据头（K）—— 拒绝安装');
            if (size > L.maxPathBytes) throw new Error(`tar 长名元数据过长（${size} 字节）`);
            longName = cstr(tar, dataStart, size);
        } else if (type === 'x') {
            if (size > 64 * 1024) throw new Error('pax 扩展头过大');
            const fields = paxFieldsOf(tar.subarray(dataStart, dataStart + size), 'x');
            if (fields['path'] !== undefined) paxPath = fields['path'];
            if (fields['size'] !== undefined) {
                if (!/^\d+$/.test(fields['size'])) throw new Error(`pax size 非法：${fields['size']}`);
                paxSize = Number.parseInt(fields['size'], 10);
                if (!Number.isSafeInteger(paxSize)) throw new Error(`pax size 过大：${fields['size']}`);
            }
        } else if (type === 'g') {
            // pax global header：只校验格式并显式忽略（global 里出现 path/size 不应污染后续条目）
            if (size > 64 * 1024) throw new Error('pax global 头过大');
            paxFieldsOf(tar.subarray(dataStart, dataStart + size), 'g');
        } else {
            if (type === '1') throw new Error('内容包含 hardlink 条目 —— 拒绝安装');
            if (type === '2') throw new Error('内容包含 symlink 条目 —— 拒绝安装');
            if (type !== '0' && type !== '\0' && type !== '5') {
                throw new Error(`内容包含不支持的 tar 条目类型 ${JSON.stringify(type)} —— 拒绝安装`);
            }
            entryCount += 1;
            if (entryCount > L.maxEntries) {
                throw new Error(`内容包条目数超过上限（${L.maxEntries}）—— 拒绝 tar bomb`);
            }
            const fullName = paxPath ?? longName ?? (prefix !== '' ? `${prefix}/${name}` : name);
            longName = null;
            paxPath = null;
            paxSize = null;
            if (Buffer.byteLength(fullName, 'utf8') > L.maxPathBytes) {
                throw new Error(`tar 条目路径过长（>${L.maxPathBytes} 字节）`);
            }
            const rel = fullName.startsWith('package/') ? fullName.slice('package/'.length) : fullName;
            if (rel !== '' && rel !== '.' && !rel.startsWith('/')) {
                const target = safeJoin(root, rel);
                if (target !== null) {
                    if (seen.has(target)) throw new Error(`tar 有重复条目：${rel}`);
                    seen.add(target);
                    if (type === '5') {
                        await mkdir(target, { recursive: true, mode: PRIVATE_DIR_MODE });
                    } else {
                        if (size > L.maxFileBytes) {
                            throw new Error(`tar 单文件超过上限（${size} > ${L.maxFileBytes}）：${rel}`);
                        }
                        totalBytes += size;
                        if (totalBytes > L.maxTotalBytes) {
                            throw new Error(`tar 解压总量超过上限（${L.maxTotalBytes}）—— 拒绝 tar bomb`);
                        }
                        await mkdir(dirname(target), { recursive: true, mode: PRIVATE_DIR_MODE });
                        await writeFile(target, tar.subarray(dataStart, dataStart + size), { mode: PRIVATE_FILE_MODE });
                        try {
                            // 只留属主位（0o700）：去掉 setuid / setgid / sticky 与组/其它位，保留属主可执行位
                            await chmod(target, mode > 0 ? mode & 0o700 : PRIVATE_FILE_MODE);
                        } catch {
                            /* 平台不支持可执行位（Windows）：忽略 */
                        }
                    }
                }
            }
        }
        offset = dataStart + Math.ceil(size / 512) * 512;
    }
    // 最后一个条目的 512 padding 被截掉：offset 已越过包尾
    if (offset > tar.length) {
        throw new Error('tar 截断：最后一个条目的 padding 不完整');
    }
    // 尾巴不是 512 对齐的零块 = 截断（或多余垃圾）
    if (offset < tar.length && tar.subarray(offset).some((byte) => byte !== 0)) {
        throw new Error('tar 尾部不完整（截断或含多余数据）');
    }
}

/** 校验 SRI 完整性（只接受 `sha512-<base64>` / `sha256-<base64>`；sha1 与未知算法拒绝） */
export function verifyIntegrity(buffer: Uint8Array, integrity: string): void {
    const parsed = parseIntegrity(integrity);
    if (parsed === null) {
        const algo = typeof integrity === 'string' ? integrity.slice(0, Math.max(integrity.indexOf('-'), 0)) : '';
        if (algo === 'sha1') throw new Error('integrity 算法不支持：sha1（只接受 sha512 / sha256）');
        throw new Error(`integrity 格式不认识或缺失：${String(integrity)}`);
    }
    const got = createHash(parsed.algorithm).update(buffer).digest('base64');
    if (got !== parsed.digest) throw new Error('内容包校验不通过（integrity 不匹配）');
}

export interface InstallContentOptions {
    home: string;
    version: string;
    tarballUrl: string;
    /** SRI 完整性（必填；缺失 / 格式不认识 / 算法不支持 → 拒绝安装，fail closed） */
    integrity: string;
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
    // fail closed：没有 integrity（或格式 / 算法不认识）拒绝安装 —— 连暂存目录都不建、不下载
    if (typeof opts.integrity !== 'string' || parseIntegrity(opts.integrity) === null) {
        throw new Error(`缺少可用的 integrity（${String(opts.integrity)}）—— 拒绝安装内容包`);
    }
    const root = runtimeRootOf(opts.home);
    await mkdir(root, { recursive: true, mode: PRIVATE_DIR_MODE });
    const finalDir = contentDirOf(opts.home, opts.version);
    const staging = join(root, `.staging-${opts.version}-${String(process.pid)}`);
    await rm(staging, { recursive: true, force: true });
    await mkdir(staging, { recursive: true, mode: PRIVATE_DIR_MODE });
    try {
        const fetchImpl = (opts.fetch ?? fetch) as typeof fetch;
        const res = await fetchImpl(opts.tarballUrl, { signal: AbortSignal.timeout(opts.timeoutMs ?? 120_000) });
        if (!res.ok) throw new Error(`下载内容包失败：HTTP ${String(res.status)}（${opts.tarballUrl}）`);
        const buffer = new Uint8Array(await res.arrayBuffer());
        verifyIntegrity(buffer, opts.integrity);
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

/**
 * 壳侧内容更新失败（或回滚后旧内容仍起不来）时，拼给 UI 看的一句话。
 * 必须说清三件事：目标版本、失败原因、回滚后现在是什么状态。
 */
export function contentUpdateFailureMessage(opts: {
    nextVersion: string;
    beforeVersion: string;
    newError: string;
    oldError?: string;
}): string {
    if (opts.oldError !== undefined) {
        return `内容更新到 ${opts.nextVersion} 失败：${opts.newError}。已回退到旧内容 ${opts.beforeVersion}，但旧内容也无法启动：${opts.oldError}`;
    }
    return `内容更新到 ${opts.nextVersion} 失败：${opts.newError}。已回退到旧内容 ${opts.beforeVersion} 并恢复服务。`;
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
