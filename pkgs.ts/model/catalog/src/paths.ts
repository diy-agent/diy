// paths.ts — 模型配置目录（`<数据根>/model/`）内的固定文件名（唯一口径）。
//
// 2026-12-29 起模型配置迁到 `<数据根>/model/`（docs/plans/2026-12-29-model-sources.md）：
//
//   <modelHome>/config.yaml              配置层（accounts / filter / 覆盖 / defaultModel / sources）
//   <modelHome>/sources/<sourceId>.json  各来源（统一 models.dev 格式）
//   <modelHome>/sources/<sourceId>.etag  URL 来源的 ETag（与缓存同名）
//
// 本文件只拼路径、不做 IO；`home` 参数 = **模型配置目录**（`<数据根>/model`，即 model-runtime 的 modelHome）。

import { join } from 'node:path';

/** 内置 models.dev 来源的 id（缓存 `sources/models.dev.json`；与 models-dev-snapshot 的 DEFAULT_SOURCE_ID 同值） */
export const MODELS_DEV_SOURCE_ID = 'models.dev';

/** 内置自定义 provider 来源的 id（本地 `sources/custom.json`，写侧 saveProvider 写它） */
export const CUSTOM_SOURCE_ID = 'custom';

/** 配置层文件：`<modelHome>/config.yaml` */
export function configPath(home: string): string {
    return join(home, 'config.yaml');
}

/** 来源目录：`<modelHome>/sources` */
export function sourcesDir(home: string): string {
    return join(home, 'sources');
}

/** 内置自定义来源文件：`<modelHome>/sources/custom.json` */
export function customSourcePath(home: string): string {
    return join(sourcesDir(home), 'custom.json');
}

/** 某个来源的缓存 / 文件路径：`<modelHome>/sources/<sourceId>.json` */
export function sourceFilePath(home: string, sourceId: string): string {
    return join(sourcesDir(home), `${sourceId}.json`);
}

/** 某个来源的 ETag 文件：`<modelHome>/sources/<sourceId>.etag` */
export function sourceEtagFilePath(home: string, sourceId: string): string {
    return join(sourcesDir(home), `${sourceId}.etag`);
}

/** 来源 id 形状（也是缓存文件名）：字母数字开头，只含字母数字 + `. _ -` */
export const SOURCE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
