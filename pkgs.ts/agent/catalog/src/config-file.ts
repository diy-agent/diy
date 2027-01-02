// config-file.ts — 读 `<modelHome>/config.yaml`（配置层）+ YAML 解析缓存（按 路径 + mtime + 大小 判新旧）。
//
// 为什么必须有缓存：`config.yaml` 的每个 catalog 调用都会读（选模型 / 窗口 / 价目各一趟）；
// 文件没变就没必要重解析 —— mtime 变了自动失效，「改 config.yaml → 界面立刻变」的语义不变。
// 来源 JSON 的缓存与读取在 sources.ts（那边的错要变成来源状态，不抛）。

import { existsSync, readFileSync, statSync } from 'node:fs';
import { load as loadYaml } from 'js-yaml';
import { CatalogError, isEmptyDocument } from './errors.js';
import { configPath } from './paths.js';
import type { RawConfig } from './raw.js';

/** 读 config.yaml 的解析结果（顶层必须是映射；空文档当 `{}`）。 */
export function loadConfig(home: string): RawConfig {
    const path = configPath(home);
    const raw = readYamlFile(path);
    if (raw === null) return {};
    if (!isRecord(raw)) throw new CatalogError('catalog/invalid-config', `${path} 顶层必须是映射`, path);
    return raw as RawConfig;
}

/**
 * YAML 解析缓存：按 **路径 + mtime + 大小** 判新旧。
 *
 * 缓存的是**解析结果**（不可变只读对象）；调用方不许改它。
 */
const yamlCache = new Map<string, { stamp: string; value: unknown }>();

export function readYamlFile(path: string): unknown {
    if (!existsSync(path)) return null;
    const stat = statSync(path);
    const stamp = `${String(stat.mtimeMs)}:${String(stat.size)}`;
    const hit = yamlCache.get(path);
    if (hit !== undefined && hit.stamp === stamp) return hit.value;
    try {
        const value = loadYaml(readFileSync(path, 'utf-8'));
        yamlCache.set(path, { stamp, value });
        return value;
    } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause);
        // 「空文档」不是坏配置：0 字节、只有空行、只有注释的 YAML 都是合法的空文档，
        // 但 js-yaml 一律抛 `expected a document, but the input is empty`。当成 `{}` ——
        // 否则一个 `touch` 出来的空 config.yaml 会让读侧报「解析失败」，界面上就是
        // 「目录空着 + 一条读不懂的错误」，而配置页正要去填它。
        if (isEmptyDocument(message)) return {};
        throw new CatalogError('catalog/invalid-config', `${path} 解析失败：${message}`, path);
    }
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
