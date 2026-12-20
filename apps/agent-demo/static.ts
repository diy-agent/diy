// static.ts —— demo 静态文件路径边界（纯函数，单测直接跑）。
//
// 用 path.relative 判「在 dist 内」：startsWith(DIST) 会把共同前缀的兄弟目录
// （如 /a/dist-evil/x 对 /a/dist）误判成「在 dist 里」。批 23 / u79。

import { isAbsolute, relative, resolve, sep } from 'node:path';

/** URL pathname → dist 内的文件路径；越界 / 等于 dist 根（空相对路径）返回 undefined */
export function staticFileOf(distDir: string, pathname: string): string | undefined {
    const root = resolve(distDir);
    const file = resolve(root, pathname.replace(/^\/+/, ''));
    const rel = relative(root, file);
    if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return undefined;
    return file;
}
