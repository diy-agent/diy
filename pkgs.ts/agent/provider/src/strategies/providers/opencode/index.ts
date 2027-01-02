// strategies/providers/opencode/index.ts — opencode 网关的**唯一**私有约定
//
// 只保留 `x-opencode-session`：opencode 网关缺了它直接 400 `MissingSessionID`。
//
// 已删除：
//   · `prompt_cache_retention`（OpenAI 5.1 的字段，not opencode；没人能说清它在这里的语义）
//   · `multiPartToolContent`（模型/网关能力位，没有 models.dev 数据；默认 false 的
//     ai-sdk fallback 会把图片 JSON 化成数字文本）
//
// 2026-12-07 用户裁决：不单独为 opencode 做奇怪设置，以标准为主；只留网关硬要求。

import type { ProviderStrategy, StrategyContext } from '../../types.js';

/** 网关要求的会话路由 header（缺了直接 400 `MissingSessionID`） */
export const SESSION_HEADER = 'x-opencode-session';

/** 会话标识占位符（provider defaults 的表头值用；由调用方逐次替换） */
export const SESSION_PLACEHOLDER = '$SESSION';

/** opencode 端点要求的默认 header */
export const OPENCODE_HEADERS: Readonly<Record<string, string>> = {
    [SESSION_HEADER]: SESSION_PLACEHOLDER,
};

/** 补会话路由 header；没有 sessionId 就整体跳过（空串会被网关当成显式路由键） */
export function withSessionHeader(headers: Record<string, string>, ctx: StrategyContext): Record<string, string> {
    const sessionId = ctx.sessionId;
    if (sessionId === undefined || sessionId === '') return headers;
    return { ...headers, [SESSION_HEADER]: sessionId };
}

/** opencode 网关策略：只补 session header */
export const opencodeProvider: ProviderStrategy = {
    name: 'opencode',
    transformHeaders: withSessionHeader,
};
