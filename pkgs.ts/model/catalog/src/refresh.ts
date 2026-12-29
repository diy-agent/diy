// refresh.ts — 多来源刷新：config.yaml 里每个 enabled 的 URL 来源各拉一次（带 ETag，失败不抛）。
//
// 内置 `models.dev` 来源也是 URL 来源（`sources/models.dev.json` 缓存）；本地 `file` 来源不刷新。
// 定时（启动一次 + 每 6 小时）与手动（`models.refreshSnapshot`）走同一份 `refreshSources`。

import { refreshSource, type SnapshotRefreshResult } from '@diy-agent/models-dev-snapshot';
import { loadConfig } from './config-file.js';
import { resolveSources } from './sources.js';

/** 刷新所有 enabled 的 URL 来源（可只用 `only` 收窄到某几个 id）；逐个失败只记结果，不抛。 */
export async function refreshSources(
    home: string,
    options?: { readonly only?: readonly string[] },
): Promise<SnapshotRefreshResult[]> {
    const config = loadConfig(home);
    const { sources } = resolveSources(config.sources);
    const targets = sources.filter(
        (source) =>
            source.enabled &&
            source.url !== undefined &&
            (options?.only === undefined || options.only.includes(source.id)),
    );
    return Promise.all(targets.map((source) => refreshSource(home, source.id, source.url as string)));
}

/**
 * 定时刷新所有 URL 来源：启动先拉一次，之后每 `intervalMs` 一次；关服时调返回的停止函数。
 * 失败只 warn（回调 `log`），不炸 —— 网络抖动不该让实例崩或卡启动。
 */
export function startSourcesRefresh(
    home: string,
    intervalMs: number,
    log?: (line: string) => void,
): () => void {
    const run = (): void => {
        void refreshSources(home).then(
            (results) => {
                for (const result of results) {
                    if (result.state === 'failed') {
                        log?.(`模型来源 "${result.id}" 刷新失败：${result.error ?? '未知原因'}`);
                    }
                }
            },
            (cause: unknown) => {
                const message = cause instanceof Error ? cause.message : String(cause);
                log?.(`模型来源刷新异常：${message}`);
            },
        );
    };
    run();
    const timer = setInterval(run, intervalMs);
    timer.unref?.();
    return () => clearInterval(timer);
}
