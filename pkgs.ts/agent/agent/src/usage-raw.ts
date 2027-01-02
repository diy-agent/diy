// usage-raw.ts —— 从上游原始 usage JSON 里找缓存两桶 + 推理桶（各家字段名不同）。

/**
 * 从上游原始 usage 里找缓存两桶 + 推理桶（对齐 opencode mapUsage 的 fallback 链）：
 *   cacheRead  = prompt_tokens_details.cached_tokens ?? prompt_cache_hit_tokens ?? cached_tokens ?? cache_read_input_tokens
 *   cacheWrite = prompt_tokens_details.cache_write_tokens ?? cache_created_input_tokens
 *   reasoning  = completion_tokens_details.reasoning_tokens ?? reasoning_tokens
 * 没报 → undefined（未知 ≠ 0）。
 *
 * 为什么要自己从 raw 找：`@ai-sdk/openai-compatible` 只认 `prompt_tokens_details.cached_tokens`，
 * 且**缺报时补 0** —— DeepSeek 原生用 `prompt_cache_hit_tokens`，那种网关会被记成「零命中」、
 * 按全价算钱。直接读 raw 就能把别名认出来，也能分清「报了个 0」与「没报」。
 */
export function usageBucketsOfRaw(raw: unknown): {
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
    reasoningTokens?: number;
} {
    if (raw === null || typeof raw !== 'object') return {};
    const rec = raw as Record<string, unknown>;
    const details = rec['prompt_tokens_details'];
    const promptDetails =
        details !== null && typeof details === 'object' ? (details as Record<string, unknown>) : undefined;
    const outDetailsRaw = rec['completion_tokens_details'];
    const outDetails =
        outDetailsRaw !== null && typeof outDetailsRaw === 'object'
            ? (outDetailsRaw as Record<string, unknown>)
            : undefined;
    const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
    const cacheRead =
        num(promptDetails?.['cached_tokens']) ??
        num(rec['prompt_cache_hit_tokens']) ??
        num(rec['cached_tokens']) ??
        num(rec['cache_read_input_tokens']);
    const cacheWrite = num(promptDetails?.['cache_write_tokens']) ?? num(rec['cache_created_input_tokens']);
    const reasoning = num(outDetails?.['reasoning_tokens']) ?? num(rec['reasoning_tokens']);
    return {
        ...(cacheRead === undefined ? {} : { cacheReadTokens: cacheRead }),
        ...(cacheWrite === undefined ? {} : { cacheWriteTokens: cacheWrite }),
        ...(reasoning === undefined ? {} : { reasoningTokens: reasoning }),
    };
}
