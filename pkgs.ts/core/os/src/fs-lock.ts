// src/main/core/fs-lock.ts
// 🎯 文件锁：pid 文件 + 原子 mkdir，防止多实例冲突
//
// ⚠️ 2026-11-01：`tryLock` 变 async —— `removeDirRobust` 改成异步后，release 不能在里面
//   await 同步函数。Node 单线程，同步 IO 卡死主进程是原则问题（用户裁）。

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { removeDirRobust } from './rm.js';
import { join } from 'node:path';

/** pid 文件的原子写（tmp + rename）：os 不依赖 tools（依赖方向 tools → os） */
function writePidFile(file: string, content: string): void {
    const tmp = `${file}.${String(process.pid)}.tmp`;
    writeFileSync(tmp, content, 'utf-8');
    renameSync(tmp, file);
}

/**
 * 尝试获取文件锁（基于 pid 文件）。
 * 获取成功返回 release 函数，失败返回 null。
 */
export async function tryLock(lockPath: string, timeout: number): Promise<{ release(): Promise<void> } | null> {
    const start = Date.now();
    while (Date.now() - start < timeout) {
        try {
            // 原子创建：mkdir 在已存在时会抛异常
            mkdirSync(lockPath, { recursive: false });
            // 写入 pid（原子写）
            writePidFile(join(lockPath, 'pid'), String(process.pid));
            return {
                release: async () => {
                    try {
                        await removeDirRobust(lockPath);
                    } catch {
                        /* 其他进程可能已清理 */
                    }
                },
            };
        } catch {
            // 目录已存在（被其他进程锁定）
            // 检查 pid 文件是否过期
            const pidFile = join(lockPath, 'pid');
            if (existsSync(pidFile)) {
                try {
                    const pid = parseInt(readFileSync(pidFile, 'utf-8'), 10);
                    // macOS: kill -0 检查进程是否存在
                    try {
                        process.kill(pid, 0);
                        // 进程还活着，继续等待
                    } catch {
                        // 进程已死，释放锁
                        try {
                            await removeDirRobust(lockPath);
                        } catch {}
                        continue;
                    }
                } catch {
                    /* pid 文件损坏 */
                }
            }
            // 等待重试
            const wait = Math.min(100, timeout - (Date.now() - start));
            if (wait > 0) {
                // 忙等待（桌面工具场景，微秒级争抢）
            }
        }
    }
    return null;
}
