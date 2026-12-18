import type { Migration } from './types.js';

/**
 * 会话级上下文快照落库（2026-12-18，缓存前缀修复）：
 * `agent_session_state.context_state TEXT` —— 存上次真发的 system 信封（help+vars）、
 * 变量树 cursor（DeltaSnapshot）与 tools 指纹。
 *
 * 为什么要有它：重启后 `ContextSession.open()` 原本会用当前变量树重渲染 system，
 * 于是每次重启的 system 字节都变 → 整段 prompt 前缀缓存失效（实测 87/87 次 system 变更
 * 都发生在进程重启之后）。落这一列后，重启恢复沿用旧 system + 旧 cursor，变量变化走 user 增量；
 * tools 定义变了则靠其中的指纹识别并触发自动压缩换段。
 */
export const migration: Migration = {
    id: 'context-state',
    title: 'agent_session_state.context_state（会话级 system 快照 + 变量树 cursor + tools 指纹）',
    plan: {
        from: 'agent_session_state 没有上下文快照列（重启只能重渲染 system）',
        to: 'agent_session_state.context_state TEXT（JSON：system / snapshot / toolsHash）',
        note: '只加一列（可空）；旧行 context_state = NULL 时按老行为重建一次',
        rows: (rt): number => {
            if (!rt.hasTable('agent_session_state')) return 0;
            return (rt.db.prepare('SELECT COUNT(*) AS n FROM agent_session_state').get() as { n: number }).n;
        },
    },
    done: (rt): boolean =>
        rt.hasTable('agent_session_state') && rt.columns('agent_session_state').has('context_state'),
    up: (rt): void => {
        if (!rt.hasTable('agent_session_state')) return;
        rt.transaction(() => {
            if (!rt.columns('agent_session_state').has('context_state')) {
                rt.db.exec('ALTER TABLE agent_session_state ADD COLUMN context_state TEXT');
                rt.log('context-state：agent_session_state 加 context_state 列');
            }
        });
    },
};
