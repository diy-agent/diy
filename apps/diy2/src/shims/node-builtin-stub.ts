// node-builtin-stub —— 浏览器构建时 `fs` / `path` 的占位模块。
//
// 为什么需要：`@a2ui/agent` 的 Node-only 模块（FileSystemCatalogProvider / Skill）在顶层
// `import * as fs from 'fs'` / `import * as path from 'path'`，而它的包根 barrel 会把它们
// 一起拉进浏览器图 —— rolldown 于是对每个内置模块报「externalized for browser compatibility」。
// 浏览器里这些 Node provider 根本不会被调用（我们只用 InMemoryCatalogProvider / Express 编译），
// 所以把内置模块指到本文件（vite 配置 resolve.alias）。
//
// 导出名要覆盖代码里引用的全部（否则 rolldown 报 IMPORT_IS_UNDEFINED）：真被调用就抛错，
// 让「不该在浏览器走的 Node 路径」立刻显形，而不是悄悄拿到 undefined。

const unavailable = (name: string): never => {
    throw new Error(`浏览器构建里没有 Node 内置模块：${name}`);
};

// path 的少量纯字符串操作（Skill 构造里用到，给个合理实现）
export const sep = '/';
export const posix = {
    sep: '/',
    isAbsolute: (p: string): boolean => p.startsWith('/'),
};
export const win32 = {
    sep: '\\',
    isAbsolute: (p: string): boolean => /^[A-Za-z]:[\\/]/.test(p),
};
export const join = (...parts: string[]): string => parts.filter((p) => p !== '').join('/');
export const dirname = (p: string): string => {
    const index = p.lastIndexOf('/');
    return index <= 0 ? '.' : p.slice(0, index);
};

// fs 的调用（FileSystemCatalogProvider / Skill 落盘）在浏览器里一律不可用
export const existsSync = (): boolean => false;
export const readFileSync = (): never => unavailable('fs.readFileSync');
export const writeFileSync = (): never => unavailable('fs.writeFileSync');
export const mkdirSync = (): never => unavailable('fs.mkdirSync');
export const realpathSync = (): never => unavailable('fs.realpathSync');
export const rmSync = (): never => unavailable('fs.rmSync');
