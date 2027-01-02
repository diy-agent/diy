// atomic.ts — 本包唯一的整文件写原语：同目录 tmp → rename 覆盖。
//
// 为什么必须有：直接 `writeFileSync(目标, …)` 是先清空再写，写失败（磁盘满 / 中断）会留下
// 半截文件，而 model.yaml / providers.custom.yaml 是用户手编的**唯一真源**，写坏就是丢配置。
// 语义与 apps/diy-app/src/main/core/atomic-write.ts 对齐（那是 diy-app 的实现，本包不依赖
// diy-app，故按同一口径留一份最小实现）：
//   · 成功 = 目标整体换成新内容；rename 是 POSIX 原子操作，读者看不到半截。
//   · 失败 = 原样上抛，目标文件逐字不变；自己的 tmp 尽力清掉。
//   · tmp 必须与目标同目录（跨目录 rename 退化 copy+unlink，丢原子性）。
//   · tmp 名带 pid + 随机串，避免两个进程同时写互相踩。
//   · **一律 0600**（只给属主读写）：本包写的 config.yaml 含 API key / custom.json 是手编配置源。
//     不继承旧权限位（旧文件若是 0644 也收紧），也不靠 umask（umask 022 下新建会是 0644）。
//     权限位只在 POSIX 上有意义；Windows 上 chmod 失败直接忽略。

import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

/** 敏感配置文件的权限：属主读写（0600） */
const PRIVATE_MODE = 0o600;

export function writeFileAtomic(path: string, content: string): void {
    const tmp = join(dirname(path), `${basename(path)}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`);
    try {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(tmp, content, { encoding: 'utf-8', mode: PRIVATE_MODE });
        applyPrivateMode(tmp);
        renameSync(tmp, path);
    } catch (e) {
        try {
            rmSync(tmp, { force: true });
        } catch {
            /* 真正的错因在 e 里 */
        }
        throw e;
    }
}

function applyPrivateMode(file: string): void {
    try {
        chmodSync(file, PRIVATE_MODE);
    } catch {
        /* Windows 等不支持 POSIX 权限位的平台：忽略 */
    }
}
