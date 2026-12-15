// envelope.ts —— 事件信封的**生产侧**小工具。
//
// 消费侧的兼容派生在协议里（`eventScopeOf` / `eventTargetOf`：老条目没有字段时按今天的行为推）。
// 这里只解决一件事：产生条目时把 `source` 拼对 —— 它是**事实**，不该在五处调用点各拼一次，
// 拼法一旦不一致，界面上就会出现「同一种来源两种写法」。

import type { EventSource } from '@diy-agent/protocol';

import type { Author } from './types';

/**
 * `Author` → 结构化的来源。
 *
 * 三种角色今天都在用：
 *   · 人 —— 带 `via:'ui'`（点按钮 / 打字的主体都是人，壳不该成为一种来源）
 *   · bot —— `botId` 是实例 id（`bot-<领域>`），不是人设 id
 *   · 系统 —— 平台自己的动作（提问结算、启动恢复）
 */
export function sourceOf(author: Author): EventSource {
    if (author.role === 'human') return { kind: 'human', id: author.id, label: author.name, via: 'ui' };
    if (author.role === 'bot') return { kind: 'bot', botId: author.id, label: author.name };
    return { kind: 'system', id: author.id, label: author.name };
}
