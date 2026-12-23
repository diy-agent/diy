// docs-mounts.ts —— 通用文档挂载（2026-12-22 批 10）：把项目目录挂成上下文文档树。
//
// 形状（`vars.docs`）：`{ "<挂载根目录 key>": { "<相对路径>": { size, desc? } } }`
//   · 顶层 key = **从家目录算的目录路径**（`~/git/diy/diy/docs` → `git/diy/diy/docs`；不在家目录下 → 绝对路径）
//     —— 不取配置里写的 path 原样（那可能是 `docs` 这种单词，要取名、会冲突）；key 直接由解析后的真实目录算出
//   · 值 = 该目录递归的 md 元数据：相对路径 → `{ size: 字节数, desc: frontmatter 的 desc }`
//   · 只收 `.md`；跳过 `.` 开头的目录 / 文件；递归全量平铺（不折叠）
//   · `desc` **只取 frontmatter**（截 60 字）；**没有 desc 就整个字段不输出**（省 token）
//
// 默认挂载：**只挂项目 `docs`**（`<项目目录>/docs`，存在才有，不写进配置）。
// 其余目录（项目 kb `.diy/knowledge`、设备 kb、别的项目 docs…）一律要显式挂：
//   · 真源 = `<项目目录>/.diy/mounts.yaml` 的 `mounts: [path...]`
//   · 编辑入口 = `diy2 docs add/remove` / RPC `docs.*` / 项目页「文档挂载」UI
//
// 为什么是一棵「目录 → 文档树」而不是每类内容一个专用索引（kb / docs 各一份）：
// 索引就是「挂载目录树」，以后要挂别的扩展内容也是加一个挂载目录，不用再写一套 provider。

import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

import { dump as dumpYaml, load as loadYaml } from 'js-yaml';
import { readFrontmatter } from '@diy-agent/kb';
import type { ContextProvider } from '@diy-agent/context';

import { dropWatchCache, watchedValue } from './watch-cache';

/** 默认挂载的挂载根 path（相对项目目录） */
export const DEFAULT_DOC_MOUNT = 'docs';

/** 配置文件名（相对项目目录） */
export const DOC_MOUNTS_FILE = join('.diy', 'mounts.yaml');

/** desc 截断长度 */
const DESC_MAX = 60;

/** 一条 md 的元数据（`desc` 缺省 = 没有 frontmatter desc，字段整个不输出） */
export interface DocMeta {
    readonly size: number;
    readonly desc?: string;
}

/** 一棵文档树：相对路径（posix）→ 元数据 */
export type DocTree = Record<string, DocMeta>;

/** `vars.docs` 的值：挂载根目录 key（家目录相对路径）→ 文档树 */
export type DocsMountsValue = Record<string, DocTree>;

/** 一个挂载根（解析后的真实目录） */
export interface DocMount {
    /** 挂载根 path（配置里写的原样；默认挂载是 `docs`） */
    readonly path: string;
    /** 解析后的绝对目录 */
    readonly dir: string;
    /** 是否默认挂载（`docs`） */
    readonly isDefault: boolean;
}

/** 项目目录展开：`~` 开头 → 家目录（项目目录可能是 `~/git/x` 这种存法） */
function expandHome(dir: string): string {
    if (dir === '~') return homedir();
    if (dir.startsWith('~/')) return join(homedir(), dir.slice(2));
    return dir;
}

/** 项目挂载配置文件路径 */
export function docMountsConfigPath(projectDir: string): string {
    return join(expandHome(projectDir), DOC_MOUNTS_FILE);
}

/** 读配置里的挂载列表（`mounts: [path...]`）；没有文件 / 坏文件 / 非数组 → `[]` */
export function readDocMountPaths(projectDir: string): string[] {
    let text: string;
    try {
        text = readFileSync(docMountsConfigPath(projectDir), 'utf-8');
    } catch {
        return [];
    }
    try {
        const doc = loadYaml(text) as unknown;
        if (doc === null || typeof doc !== 'object') return [];
        const mounts = (doc as { mounts?: unknown }).mounts;
        if (!Array.isArray(mounts)) return [];
        return mounts
            .filter((item): item is string => typeof item === 'string')
            .map((item) => item.trim())
            .filter((item) => item !== '');
    } catch {
        return [];
    }
}

/** 写配置里的挂载列表（整份重写；空列表写成 `mounts: []`） */
export function writeDocMountPaths(projectDir: string, paths: readonly string[]): void {
    const file = docMountsConfigPath(projectDir);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, dumpYaml({ mounts: [...paths] }), 'utf-8');
}

/** 把配置里写的 path 解析成绝对目录（`~` 展开；相对 = 相对项目目录） */
export function resolveDocMountPath(projectDir: string, path: string): string {
    if (path === '~') return homedir();
    if (path.startsWith('~/')) return join(homedir(), path.slice(2));
    if (isAbsolute(path)) return resolve(path);
    return resolve(expandHome(projectDir), path);
}

/**
 * 挂载根在 `vars.docs` 里的 key：**从家目录算的相对路径**（posix；`~/git/diy/diy/docs` → `git/diy/diy/docs`）。
 *
 * 为什么不用配置里写的 path 原样（2026-12-23 用户）：写 `docs` 这种单词要单独取名、随时加目录会冲突；
 * 用「真实目录相对家目录的路径」——自动、唯一、看得出是哪个目录。家目录本身 → `~`；不在家目录下 → 绝对路径。
 */
export function docMountKeyOf(dir: string): string {
    const home = homedir();
    const abs = resolve(dir);
    if (abs === home) return '~';
    const rel = relative(home, abs);
    if (rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)) return rel.split(sep).join('/');
    return abs;
}

/**
 * 当前项目的挂载根列表：默认 `docs` + 配置里的（去重：配置里写了 `docs` 也算一条）。
 * 不检查目录是否存在（调用方按需判）。
 */
export function docMountsOf(projectDir: string): DocMount[] {
    const out: DocMount[] = [];
    const seen = new Set<string>();
    const add = (path: string, isDefault: boolean): void => {
        if (seen.has(path)) return;
        seen.add(path);
        out.push({ path, dir: resolveDocMountPath(projectDir, path), isDefault });
    };
    add(DEFAULT_DOC_MOUNT, true);
    for (const path of readDocMountPaths(projectDir)) add(path, false);
    return out;
}

/** 递归收集 `*.md`（跳过 `.` 开头的目录 / 文件；返回相对根的 posix 路径，已排序） */
function walkMd(root: string): string[] {
    const out: string[] = [];
    const walk = (at: string): void => {
        let names: string[];
        try {
            names = readdirSync(at);
        } catch {
            return;
        }
        for (const name of names) {
            if (name.startsWith('.')) continue;
            const full = join(at, name);
            let stat;
            try {
                stat = statSync(full);
            } catch {
                continue;
            }
            if (stat.isDirectory()) {
                walk(full);
                continue;
            }
            if (name.endsWith('.md')) out.push(relative(root, full).split(sep).join('/'));
        }
    };
    walk(root);
    return out.sort();
}

/** frontmatter 的 desc（截 60 字）；没有就是空串 */
function descOf(file: string): string {
    let text: string;
    try {
        text = readFileSync(file, 'utf-8');
    } catch {
        return '';
    }
    const desc = (readFrontmatter(text)['desc'] ?? '').trim();
    if (desc === '') return '';
    return desc.length <= DESC_MAX ? desc : `${desc.slice(0, DESC_MAX - 1)}…`;
}

/** 一棵目录的文档树；目录不存在 / 没有 md → `undefined` */
export function docTreeOf(dir: string): DocTree | undefined {
    let stat;
    try {
        stat = statSync(dir);
    } catch {
        return undefined;
    }
    if (!stat.isDirectory()) return undefined;
    const files = walkMd(dir);
    if (files.length === 0) return undefined;
    const out: DocTree = {};
    for (const rel of files) {
        let size = 0;
        try {
            size = statSync(join(dir, rel)).size;
        } catch {
            /* 读不到就当 0 字节 */
        }
        const desc = descOf(join(dir, rel));
        // 没有 desc 就不写这个字段（2026-12-23 用户：空 desc 白占 token）
        out[rel] = desc === '' ? { size } : { size, desc };
    }
    return out;
}

/** 算出 `vars.docs` 的值；一个挂载根都算不出（目录不存在 / 没 md）→ `undefined`（整节缺席） */
export function docsMountsValue(projectDir: string): DocsMountsValue | undefined {
    const out: DocsMountsValue = {};
    for (const mount of docMountsOf(projectDir)) {
        const tree = docTreeOf(mount.dir);
        if (tree === undefined) continue;
        out[docMountKeyOf(mount.dir)] = tree;
    }
    return Object.keys(out).length === 0 ? undefined : out;
}

/** 挂载根列表（给人看 / CLI / UI 用）：含目录是否存在、文档数 */
export interface DocMountInfo {
    /** 配置里写的 path（CLI / UI 删改挂载用它） */
    readonly path: string;
    /** 上下文 `vars.docs` 里的顶层 key（家目录相对路径） */
    readonly key: string;
    readonly dir: string;
    readonly isDefault: boolean;
    readonly exists: boolean;
    readonly files: number;
}

export function docMountInfos(projectDir: string): DocMountInfo[] {
    return docMountsOf(projectDir).map((mount) => {
        const tree = docTreeOf(mount.dir);
        return {
            path: mount.path,
            key: docMountKeyOf(mount.dir),
            dir: mount.dir,
            isDefault: mount.isDefault,
            exists: existsSync(mount.dir),
            files: tree === undefined ? 0 : Object.keys(tree).length,
        };
    });
}

/** 加一个挂载目录（写进配置文件；已在列表里 → 原样返回 false） */
export function addDocMount(projectDir: string, path: string): boolean {
    const trimmed = path.trim();
    if (trimmed === '') return false;
    const current = readDocMountPaths(projectDir);
    if (trimmed === DEFAULT_DOC_MOUNT || current.includes(trimmed)) return false;
    writeDocMountPaths(projectDir, [...current, trimmed]);
    return true;
}

/** 删一个挂载目录（只删配置里的；默认 `docs` 删不掉 → 返回 false） */
export function removeDocMount(projectDir: string, path: string): boolean {
    const trimmed = path.trim();
    if (trimmed === '' || trimmed === DEFAULT_DOC_MOUNT) return false;
    const current = readDocMountPaths(projectDir);
    if (!current.includes(trimmed)) return false;
    writeDocMountPaths(
        projectDir,
        current.filter((item) => item !== trimmed),
    );
    return true;
}

/** 要 watch 的路径：配置目录 + 现有挂载根（目录不存在就跳过） */
function watchedPathsOf(projectDir: string): string[] {
    const paths = new Set<string>();
    const diyDir = join(expandHome(projectDir), '.diy');
    if (existsSync(diyDir)) paths.add(diyDir);
    for (const mount of docMountsOf(projectDir)) {
        if (existsSync(mount.dir)) paths.add(mount.dir);
    }
    return [...paths];
}

/** 上一次算过的挂载签名（挂载根变了 → 旧缓存 / watcher 得换到新根上） */
const lastSignatures = new Map<string, string>();

/**
 * context provider：顶层键 `docs`（每项挂载根一个动态单元，见 MAP_SECTIONS）。
 *
 * key 带挂载签名：加 / 删挂载目录后签名变 → 丢旧缓存，新 watcher 挂到新的挂载根上
 * （不然新加的目录里的 md 改动不会触发重算 —— watcher 是建缓存那一刻定死的）。
 */
export function docsMountsProvider(projectDir: string): ContextProvider {
    return {
        key: 'docs',
        provide: () => {
            const signature = docMountsOf(projectDir)
                .map((mount) => `${mount.path}=${mount.dir}`)
                .join('|');
            if (lastSignatures.get(projectDir) !== signature) {
                lastSignatures.set(projectDir, signature);
                dropWatchCache(`docs-mounts:${projectDir}:`);
            }
            const cached = watchedValue(
                `docs-mounts:${projectDir}:${signature}`,
                watchedPathsOf(projectDir),
                () => docsMountsValue(projectDir),
                { recursive: true },
            );
            return cached();
        },
    };
}
