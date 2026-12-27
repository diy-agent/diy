// startup-error.ts —— 服务端拒绝启动时写给壳 / 人看的一份可读错误（`<home>/runtime/startup-error.json`）。
//
// 为什么落盘：服务端在监听之前就失败（例如「库比当前内容新」）时端口还没开，壳等 /api/info
// 只能看到「子进程提前退出」。把可读的中文原因写到这个文件，壳在子进程失败后读它并展示在
// 更新页 / 日志里；每次起 server 前由壳清掉旧的，成功监听后服务端也清一次。

import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { localISOString } from '@diy-agent/time';

export const STARTUP_ERROR_FILE = 'startup-error.json';

export interface StartupError {
    /** 稳定错误码（如 `db-newer-than-content`） */
    code: string;
    /** 给人看的完整说明（含处理指引） */
    message: string;
    /** 结构化细节（迁移 id 等；可选） */
    detail?: Record<string, unknown>;
    /** 本地时区 ISO 时刻（带偏移，`localISOString`） */
    at: string;
}

/** 文件路径：`<home>/runtime/startup-error.json` */
export function startupErrorPath(home: string): string {
    return join(home, 'runtime', STARTUP_ERROR_FILE);
}

/** 写启动错误（同步：调用点马上要 process.exit，不能等异步 flush） */
export function writeStartupError(home: string, error: Omit<StartupError, 'at'> & { at?: string }): void {
    const path = startupErrorPath(home);
    try {
        // sync-io-ok: 启动失败前一次性落盘，随即退出进程
        mkdirSync(dirname(path), { recursive: true });
        // sync-io-ok: 同上
        writeFileSync(
            path,
            `${JSON.stringify({ ...error, at: error.at ?? localISOString(new Date()) }, null, 2)}\n`,
            'utf8',
        );
    } catch {
        /* 落盘失败不能掩盖原错误 */
    }
}

/** 清掉旧的启动错误（成功启动 / 新一次启动前） */
export function clearStartupError(home: string): void {
    try {
        // sync-io-ok: 启动前后各一次的小文件删除
        rmSync(startupErrorPath(home), { force: true });
    } catch {
        /* 清不掉不影响启动 */
    }
}

/** 读启动错误；没有 / 坏了返回 null */
export function readStartupError(home: string): StartupError | null {
    try {
        // sync-io-ok: 子进程失败后读一次小 JSON
        const raw = readFileSync(startupErrorPath(home), 'utf8');
        const value = JSON.parse(raw) as Partial<StartupError>;
        if (typeof value.code !== 'string' || typeof value.message !== 'string') return null;
        return {
            code: value.code,
            message: value.message,
            ...(value.detail !== null && typeof value.detail === 'object' ? { detail: value.detail } : {}),
            at: typeof value.at === 'string' ? value.at : '',
        };
    } catch {
        return null;
    }
}
