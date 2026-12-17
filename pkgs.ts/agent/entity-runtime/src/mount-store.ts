// mount-store.ts —— 挂载集落盘（u15）：`<home>/mounts/<房间>.json`（纯 id 数组）。
//
// 只存 id（`namespace:key`），不存值：值是现算的（挂载层的 `read()`），所以资源本身更新
// 会自动进下一个增量。读不出来（没文件 / 坏 JSON / 非字符串数组）一律当空 —— 「没挂过」是
// 合法状态，坏文件不该把整轮请求卡住。

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** 某个房间的挂载集文件路径 */
export function mountsFileOf(home: string, chatId: string): string {
    return join(home, 'mounts', `${encodeURIComponent(chatId)}.json`);
}

/** 读已挂 id 列表；没有 home / 没有文件 / 坏文件 → `[]` */
export function loadMountedIds(home: string | undefined, chatId: string): string[] {
    if (home === undefined) return [];
    try {
        const raw = JSON.parse(readFileSync(mountsFileOf(home, chatId), 'utf-8')) as unknown;
        return Array.isArray(raw) ? raw.filter((value): value is string => typeof value === 'string') : [];
    } catch {
        return [];
    }
}

/** 写已挂 id 列表（原子写：临时文件 + rename）；失败静默（内存里的挂载集照用） */
export function saveMountedIds(home: string | undefined, chatId: string, ids: readonly string[]): void {
    if (home === undefined) return;
    const file = mountsFileOf(home, chatId);
    try {
        mkdirSync(dirname(file), { recursive: true });
        const tmp = `${file}.tmp`;
        writeFileSync(tmp, JSON.stringify([...ids], null, 2));
        renameSync(tmp, file);
    } catch {
        /* 落盘失败不打断对话：下次 mount/unmount 再试 */
    }
}
