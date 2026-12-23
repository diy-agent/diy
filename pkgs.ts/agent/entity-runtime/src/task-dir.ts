// task-dir.ts —— 任务目录：`<数据根>/tasks/2026-11-21/<id>/`
//
// 三个决定：
//   1. **按创建日分桶，永不移动**。日期取自 `createdAt`（创建后不可变），所以改项目 /
//      改状态 / 改 dir 都不搬目录，也不需要额外存一列 —— 路径由 (createdAt, id) 推出来。
//   2. **平铺日期段**，不用 `YYYY/MM/DD`：最后一级都是「当日任务数」，扇出一样；
//      平铺路径更短，一年 365 个目录一眼可浏览，`rm -rf tasks/2025-*` 也能归档。
//   3. **DB 是唯一真源**。目录里只留 `journal.jsonl`（append-only 日志）与 `artifacts/`（产物）；
//      2026-12-21 用户裁：`task.md` 导出物已删（值全在 `work_tasks` 里，再导一份只会漂）。
//      存量 `task.md` 用 `sweepTaskDocs()` 一次性清掉（存 `tasks/.task-md-swept` 记号，之后不扫）。
//
// 写文件失败只记日志、不影响 DB：磁盘满 / 权限不对不该让任务存不下去。

import { appendFileSync, existsSync, mkdirSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { localISOString } from '@diy-agent/time';

import type { JournalEntry, TaskRecord } from './db';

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
export function appendJournalLine(root: string, task: TaskRecord, entry: JournalEntry): void {
    const dir = taskDirOf(root, task);
    mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, 'journal.jsonl'), `${JSON.stringify(entry)}\n`, 'utf8');
}

/**
 * 删任务不删产物：整个目录挪进 `tasks/_trash/<日期>-<id>`。
 * 直接 `rm -rf` 会把截图 / 日志一起删掉，而「删任务」通常只是不想再看到它。
 */
export function trashTaskDir(root: string, task: TaskRecord): void {
    const from = taskDirOf(root, task);
    if (!existsSync(from)) return; // 从没写过文件的旧任务：没有目录可挪
    const to = join(root, 'tasks', '_trash', `${dayOf(task.createdAt)}-${safeSegment(task.id)}`);
    mkdirSync(join(root, 'tasks', '_trash'), { recursive: true });
    renameSync(from, to);
}
