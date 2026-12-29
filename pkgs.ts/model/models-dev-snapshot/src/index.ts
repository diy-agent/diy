// models.dev 规格来源：包内兜底 + 运行时按来源刷新（每个来源独立缓存文件 + ETag）。
//
// 布局（2026-12-29 起，模型配置迁到 `<数据根>/model/`，见 docs/plans/2026-12-29-model-sources.md）：
//   · 数据根 `<modelHome>/sources/<sourceId>.json` —— 该来源的运行时缓存（下拉 / 导入来源都用它）
//     同目录 `<sourceId>.etag` —— 上一次响应的 ETag（`If-None-Match`，304 就不下载）
//     内置 models.dev 来源的 sourceId 是 `models.dev` → `sources/models.dev.json`
//   · 包内 `dist/models.dev.json` —— gen 脚本生成的打包产物，不进 git，装包即带（只有 models.dev 有）
//
// 只暴露路径，不在启动时 import 6.5 MB 的 JSON（解析要几十毫秒）。

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const SOURCE_URL = process.env['MODELS_DEV_URL'] ?? 'https://models.dev/api.json';
export const DEFAULT_INTERVAL_MS = 6 * 60 * 60 * 1000;
/** 内置 models.dev 来源的 id（IMPORTANT：与 catalog 的 BUILTIN 来源表同一口径） */
export const DEFAULT_SOURCE_ID = 'models.dev';

/**
 * 包内快照路径。
 *   · 仓内（src/ 或 dist/）：`<包根>/dist/models.dev.json`（`../dist/...`）
 *   · npm 发行物（dist 内容摊成包根）：`<包根>/models.dev.json`（`./models.dev.json`）
 */
export function bundledSnapshotPath(): string {
    const repo = fileURLToPath(new URL('../dist/models.dev.json', import.meta.url));
    const published = fileURLToPath(new URL('./models.dev.json', import.meta.url));
    return existsSync(repo) ? repo : existsSync(published) ? published : repo;
}

/** 包内快照在不在；没生成 / 没下载到时 catalog 照旧报「缺快照」。 */
export function hasBundledSnapshot(): boolean {
    return existsSync(bundledSnapshotPath());
}

export type SnapshotRefreshState = 'updated' | 'unchanged' | 'failed';

export interface SnapshotRefreshResult {
    /** 哪个来源 / 哪个缓存槽位（内置 models.dev = `models.dev`；导入来源 = config 里的 source id） */
    readonly id: string;
    readonly at: number;
    readonly state: SnapshotRefreshState;
    readonly providers?: number;
    readonly error?: string;
}

let lastRefresh: SnapshotRefreshResult | undefined;

/** 最近一次默认 models.dev 来源的拉取结果，给配置页回显用。 */
export function lastRefreshResult(): SnapshotRefreshResult | undefined {
    return lastRefresh;
}

/** 某个来源的缓存文件（`<modelHome>/sources/<sourceId>.json`） */
export function sourceCachePath(modelHome: string, sourceId: string): string {
    return join(modelHome, 'sources', `${sourceId}.json`);
}

/** 某个来源的 ETag 文件（与缓存同目录的 `<sourceId>.etag`） */
export function sourceEtagPath(modelHome: string, sourceId: string): string {
    return join(modelHome, 'sources', `${sourceId}.etag`);
}

/** 内置 models.dev 来源的运行时缓存路径（`<modelHome>/sources/models.dev.json`）。 */
export function runtimeSnapshotPath(modelHome: string): string {
    return sourceCachePath(modelHome, DEFAULT_SOURCE_ID);
}

/** 原子落盘（同目录 tmp → rename）：写一半崩掉不留半截缓存，下一次刷新还能拿到完整文件 */
function writeAtomic(path: string, content: string): void {
    const tmp = `${path}.tmp-${String(process.pid)}`;
    try {
        writeFileSync(tmp, content);
        renameSync(tmp, path);
    } catch (cause) {
        try {
            rmSync(tmp, { force: true });
        } catch {
            /* 清理失败不盖住原错 */
        }
        throw cause;
    }
}

/**
 * 拉一次某个来源写到 `<modelHome>/sources/<sourceId>.json`（带 If-None-Match）。
 *
 * 304 就什么都不写（几十字节）；失败**不抛** —— 返回失败结果（UI 要把失败原因显示出来，
 * 不能让一次网络抖动变成整页报错 / 整进程崩）。
 */
export async function refreshSource(modelHome: string, sourceId: string, url: string): Promise<SnapshotRefreshResult> {
    const target = sourceCachePath(modelHome, sourceId);
    const etagPath = sourceEtagPath(modelHome, sourceId);
    const headers: Record<string, string> = {};
    if (existsSync(etagPath)) headers['If-None-Match'] = readFileSync(etagPath, 'utf8').trim();
    const record = (result: SnapshotRefreshResult): SnapshotRefreshResult => {
        if (sourceId === DEFAULT_SOURCE_ID) lastRefresh = result;
        return result;
    };
    try {
        const response = await fetch(url, { headers });
        if (response.status === 304) {
            return record({ id: sourceId, at: Date.now(), state: 'unchanged' });
        }
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const text = await response.text();
        const parsed: unknown = JSON.parse(text);
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
            throw new Error('快照不是对象');
        }
        mkdirSync(join(modelHome, 'sources'), { recursive: true });
        writeAtomic(target, text);
        const etag = response.headers.get('etag');
        if (etag !== null) writeAtomic(etagPath, etag);
        return record({ id: sourceId, at: Date.now(), state: 'updated', providers: Object.keys(parsed).length });
    } catch (cause) {
        return record({
            id: sourceId,
            at: Date.now(),
            state: 'failed',
            error: cause instanceof Error ? cause.message : String(cause),
        });
    }
}

/** 拉一次默认 models.dev 快照写到数据根（等价于 `refreshSource(modelHome, 'models.dev', url)`）。 */
export async function refreshSnapshot(modelHome: string, url: string): Promise<SnapshotRefreshResult> {
    return refreshSource(modelHome, DEFAULT_SOURCE_ID, url);
}

/**
 * 定时拉取默认 models.dev 快照。启动先拉一次（ETag 命中很便宜），之后默认每 6 小时一次。
 * 返回停止函数，供关服时清理。
 *
 * 多来源（config.yaml 里的 URL 来源）统一在 `@diy-agent/model-catalog` 的 `startSourcesRefresh`。
 */
export function startSnapshotRefresh(modelHome: string, intervalMs: number): () => void {
    void refreshSnapshot(modelHome, SOURCE_URL);
    const timer = setInterval(() => void refreshSnapshot(modelHome, SOURCE_URL), intervalMs);
    timer.unref?.();
    return () => clearInterval(timer);
}

/** 运行时那份默认快照有多旧（毫秒），配置页显示「上次更新」。 */
export function runtimeSnapshotAge(modelHome: string): number | undefined {
    const path = runtimeSnapshotPath(modelHome);
    return existsSync(path) ? Date.now() - statSync(path).mtimeMs : undefined;
}
