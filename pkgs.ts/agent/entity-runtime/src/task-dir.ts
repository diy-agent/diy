// task-dir.ts —— 任务目录：`<数据根>/tasks/2026-11-21/<id>/`
//
// 三个决定：
//   1. **按创建日分桶，永不移动**。日期取自 `createdAt`（创建后不可变），所以改项目 /
//      改状态 / 改 dir 都不搬目录，也不需要额外存一列 —— 路径由 (createdAt, id) 推出来。
//   2. **平铺日期段**，不用 `YYYY/MM/DD`：最后一级都是「当日任务数」，扇出一样；
//      平铺路径更短，一年 365 个目录一眼可浏览，`rm -rf tasks/2025-*` 也能归档。
//   3. **DB 是唯一真源**。目录里只留 `journal.jsonl`（append-only 日志）与 `artifacts/`（产物）；
//      2026-12-21 用户裁：`task.md` 导出物已删（值全在 `work_works` 里，再导一份只会漂）。
//      存量 `task.md` 用 `sweepTaskDocs()` 一次性清掉（存 `tasks/.task-md-swept` 记号，之后不扫）。
//   4. **工作目录（Work #352 u8）**：taskDir 升格为白板 / 数据交换（路径规则不变，不落库、不进 git）：
//      brief.md（工作定义 / 设计，文件为真源、不新增 DB 字段）/ notes/（白板，谁都可写：
//      `notes/<作者>-<主题>.md`）/ files/（数据交换）/ journal.jsonl、artifacts/（已有）。
//      子目录按需创建（写的人自己 mkdir）；这里只做**只读摘要**（上下文注入 + UI 列表用）。
//
// 写文件失败只记日志、不影响 DB：磁盘满 / 权限不对不该让任务存不下去。

import {
    appendFileSync,
    existsSync,
    mkdirSync,
    readFileSync,
    readdirSync,
    realpathSync,
    renameSync,
    statSync,
    unlinkSync,
    writeFileSync,
} from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { TextDecoder } from 'node:util';

import { localISOString } from '@diy-agent/time';

import type { JournalEntry, WorkRecord } from './db';

const pad = (value: number): string => String(value).padStart(2, '0');

/** 本地时区的 YYYY-MM-DD（不用 UTC：晚上建的任务会跑到「昨天」） */
export function dayOf(at: number): string {
    const date = new Date(at);
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/**
 * 目录名里的 id 段：`:` 在 Windows 上是非法字符，历史 id（`task:t-001`）会被替换成 `-`。
 * 新 id 是 UUIDv7，原样就是安全的。
 */
function safeSegment(id: string): string {
    return id.replace(/[^A-Za-z0-9._-]/g, '-');
}

/** 任务目录（只算路径，不创建） */
export function taskDirOf(root: string, task: { id: string; createdAt: number }): string {
    return join(root, 'tasks', dayOf(task.createdAt), safeSegment(task.id));
}

/** 清掉存量 `task.md`（2026-12-21 删导出物）：扫每天的每个任务目录删掉，留记号后下次不再扫。
 *
 * `_trash/` 跳过（删任务挪过去的目录不动）；单文件删失败只跳过（下次还会再扫）。
 */
export function sweepTaskDocs(root: string): void {
    const tasksRoot = join(root, 'tasks');
    const marker = join(tasksRoot, '.task-md-swept');
    if (existsSync(marker) || !existsSync(tasksRoot)) return;
    let removed = 0;
    for (const day of readdirSync(tasksRoot, { withFileTypes: true })) {
        if (!day.isDirectory() || day.name.startsWith('_') || day.name.startsWith('.')) continue;
        for (const entry of readdirSync(join(tasksRoot, day.name), { withFileTypes: true })) {
            if (!entry.isDirectory()) continue;
            const file = join(tasksRoot, day.name, entry.name, 'task.md');
            if (!existsSync(file)) continue;
            try {
                unlinkSync(file);
                removed += 1;
            } catch {
                // 删不掉就留着：下次启动再试
            }
        }
    }
    try {
        writeFileSync(marker, `${localISOString(new Date())} removed=${String(removed)}\n`, 'utf8');
    } catch {
        // 记号写不下也不影响（只是下次再扫一遍）
    }
}

/** 追加一条日志（append-only；文件不存在就创建 —— 目录由第一次保存建好） */
export function appendJournalLine(root: string, task: WorkRecord, entry: JournalEntry): void {
    const dir = taskDirOf(root, task);
    mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, 'journal.jsonl'), `${JSON.stringify(entry)}\n`, 'utf8');
}

/**
 * 删任务不删产物：整个目录挪进 `tasks/_trash/<日期>-<id>`。
 * 直接 `rm -rf` 会把截图 / 日志一起删掉，而「删任务」通常只是不想再看到它。
 */
export function trashTaskDir(root: string, task: WorkRecord): void {
    const from = taskDirOf(root, task);
    if (!existsSync(from)) return; // 从没写过文件的旧任务：没有目录可挪
    const to = join(root, 'tasks', '_trash', `${dayOf(task.createdAt)}-${safeSegment(task.id)}`);
    mkdirSync(join(root, 'tasks', '_trash'), { recursive: true });
    renameSync(from, to);
}

// ── 工作目录（Work #352 u8）：brief.md 真源 + 顶层摘要 ─────────────────────────

/** 工作定义文档（文件为真源，**不是 DB 字段**） */
export const WORK_BRIEF_FILE = 'brief.md';
/** 白板：谁都可写（`notes/<作者>-<主题>.md`，自由命名） */
export const WORK_NOTES_DIR = 'notes';
/** 数据交换：附件 / 导出 / 中间产物 */
export const WORK_FILES_DIR = 'files';
/** 上下文摘要里 brief 前 N 字（别撑爆上下文；要全文自己读文件） */
export const WORK_BRIEF_EXCERPT_CHARS = 300;
/** 上下文摘要里顶层小清单最多几项（超量只留总数） */
export const WORK_DIR_LISTING_MAX = 12;
/** 单文件预览上限（> 这个大小不给看，防止把大日志 / 二进制倒进 UI）；Work #354 u5 */
export const WORK_FILE_PREVIEW_MAX_BYTES = 256 * 1024;

/** 工作目录顶层一项（UI 列表用；隐藏项不算） */
export interface WorkDirEntry {
    name: string;
    kind: 'file' | 'dir';
    /** 文件字节数（kind=file） */
    size?: number;
    /** 直接子项数（kind=dir；隐藏项不算） */
    count?: number;
}

/** 工作目录快照（UI 看：路径 + 顶层条目 + brief 全文） */
export interface WorkDirSnapshot {
    exists: boolean;
    /** brief.md 全文（文件不存在 / 空文件 → 无） */
    brief?: string;
    entries: WorkDirEntry[];
}

/** 工作目录里单个文件的预览（只读） */
export interface WorkDirFilePreview {
    /** 相对工作目录的路径（原样回传） */
    path: string;
    /** 文件字节数 */
    size: number;
    /** text = 下面带 content；binary / too-large = 不预览 */
    kind: 'text' | 'binary' | 'too-large';
    content?: string;
}

/** 上下文投影用的小摘要（vars.works.<号>）：brief 前 N 字 + 顶层小清单 */
export interface WorkDirDigest {
    brief?: string;
    /** 顶层小清单：文件列名、目录带子项数（`notes/ (2)`）；超量截断 + 总数 */
    files?: string[];
}

/** 隐藏项（.DS_Store 等）不进清单 */
function visible(name: string): boolean {
    return !name.startsWith('.');
}

/** 顶层条目（按名字排序；目录数直接子项） */
function listWorkDirEntries(workDir: string): WorkDirEntry[] {
    let dirents;
    try {
        dirents = readdirSync(workDir, { withFileTypes: true }).filter((entry) => visible(entry.name));
    } catch {
        return [];
    }
    const entries: WorkDirEntry[] = [];
    for (const dirent of dirents.sort((a, b) => a.name.localeCompare(b.name))) {
        const path = join(workDir, dirent.name);
        if (dirent.isDirectory()) {
            let count = 0;
            try {
                count = readdirSync(path).filter(visible).length;
            } catch {
                // 读不了子目录当 0（不影响条目存在）
            }
            entries.push({ name: dirent.name, kind: 'dir', count });
        } else {
            let size: number | undefined;
            try {
                size = statSync(path).size;
            } catch {
                // 拿不到大小就不给 size
            }
            entries.push({ name: dirent.name, kind: 'file', ...(size === undefined ? {} : { size }) });
        }
    }
    return entries;
}

/** 工作目录快照（UI「工作目录」入口用）：只读顶层 + brief.md 全文。目录不存在 → `exists: false`。 */
export function readWorkDirSnapshot(workDir: string): WorkDirSnapshot {
    if (!existsSync(workDir)) return { exists: false, entries: [] };
    let brief: string | undefined;
    try {
        brief = readFileSync(join(workDir, WORK_BRIEF_FILE), 'utf8');
    } catch {
        // 没有 brief.md / 读不了：当没有（其余照给）
    }
    return { exists: true, ...(brief === undefined ? {} : { brief }), entries: listWorkDirEntries(workDir) };
}

/**
 * 只读预览工作目录里的单个文件（Work #354 u5）：
 *   · 路径穿越 / 绝对路径 / 符号链接跑到目录外 → 抛错（`work/path-escaped`）；
 *   · 不存在 / 不是普通文件 → 抛错；
 *   · > 256KB → `{ kind: 'too-large' }`（不读内容）；
 *   · 含 NUL 字节或不是合法 UTF-8 → `{ kind: 'binary' }`（不预览）。
 */
export function readWorkDirFile(workDir: string, relPath: string): WorkDirFilePreview {
    const root = resolve(workDir);
    if (relPath.includes('\0') || relPath.startsWith('/') || /^[A-Za-z]:[\\/]/.test(relPath)) {
        throw new Error(`只能看工作目录里的相对路径：${relPath}`, { cause: { code: 'work/path-escaped' } });
    }
    const target = resolve(root, relPath);
    if (!target.startsWith(root + sep)) {
        throw new Error(`路径越界（只能看工作目录里的文件）：${relPath}`, { cause: { code: 'work/path-escaped' } });
    }
    if (!existsSync(target)) {
        throw new Error(`文件不存在：${relPath}`, { cause: { code: 'work/file-not-found' } });
    }
    // 符号链接也要扣在目录内（resolve 不跟链接；跟完再判一次）
    let realTarget: string;
    let realRoot: string;
    try {
        realRoot = realpathSync(root);
        realTarget = realpathSync(target);
    } catch {
        throw new Error(`读不了文件：${relPath}`, { cause: { code: 'work/file-not-found' } });
    }
    if (realTarget !== realRoot && !realTarget.startsWith(realRoot + sep)) {
        throw new Error(`路径越界（只能看工作目录里的文件）：${relPath}`, { cause: { code: 'work/path-escaped' } });
    }
    let stat;
    try {
        stat = statSync(realTarget);
    } catch {
        throw new Error(`读不了文件：${relPath}`, { cause: { code: 'work/file-not-found' } });
    }
    if (!stat.isFile()) {
        throw new Error(`不是普通文件（只看文件内容）：${relPath}`, { cause: { code: 'work/not-a-file' } });
    }
    if (stat.size > WORK_FILE_PREVIEW_MAX_BYTES) {
        return { path: relPath, size: stat.size, kind: 'too-large' };
    }
    const bytes = readFileSync(realTarget);
    if (bytes.includes(0)) return { path: relPath, size: stat.size, kind: 'binary' };
    let content: string;
    try {
        content = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
        return { path: relPath, size: stat.size, kind: 'binary' };
    }
    return { path: relPath, size: stat.size, kind: 'text', content };
}

/** brief 截摘要：trim 后前 N 字（超长截断并注明总字数）；空 / 无 → 无 */
function briefExcerpt(text: string): string | undefined {
    const trimmed = text.trim();
    if (trimmed === '') return undefined;
    const chars = Array.from(trimmed);
    if (chars.length <= WORK_BRIEF_EXCERPT_CHARS) return trimmed;
    return `${chars.slice(0, WORK_BRIEF_EXCERPT_CHARS).join('')}…（共 ${String(chars.length)} 字）`;
}

/**
 * 上下文投影用的工作目录摘要（`vars.works.<号>` 的 workDir/brief/files）。
 * 目录不存在 → 空对象（调用方自己给 workDir 路径，路径是纯派生的）。
 */
export function workDirDigest(workDir: string): WorkDirDigest {
    if (!existsSync(workDir)) return {};
    const out: WorkDirDigest = {};
    try {
        const brief = briefExcerpt(readFileSync(join(workDir, WORK_BRIEF_FILE), 'utf8'));
        if (brief !== undefined) out.brief = brief;
    } catch {
        // 没有 brief.md / 读不了 → 不出 brief
    }
    const entries = listWorkDirEntries(workDir);
    if (entries.length > 0) {
        const files = entries
            .slice(0, WORK_DIR_LISTING_MAX)
            .map((entry) => (entry.kind === 'dir' ? `${entry.name}/ (${String(entry.count ?? 0)})` : entry.name));
        if (entries.length > WORK_DIR_LISTING_MAX) {
            files.push(`…（共 ${String(entries.length)} 项）`);
        }
        out.files = files;
    }
    return out;
}
