import type { Migration, MigrationRuntime } from './types.js';

/**
 * project bot 审批挡覆盖（2026-12-30，Work #276；设计 docs/plans/2026-12-30-approval-switch.md）。
 *
 * `agent_bots` 加 `approval_mode TEXT`：
 *   · `NULL` = 跟随全局默认（`<home>/flow/settings.json` 的 approvalMode，缺省 auto）；
 *   · `'auto'` = 自动挡（系统自动验收归档）；`'human'` = 人接管（等人验收）。
 *   · 只对 `type='project'` 的 bot 有意义；其它 type 留 NULL（校验在代码层）。
 *
 * 幂等：列已存在就跳过（不改历史 001–159 文件）。存量行全部 NULL = 跟随全局（兼容默认）。
 */
function hasColumn(rt: MigrationRuntime, table: string, column: string): boolean {
    return rt.hasTable(table) && rt.columns(table).has(column);
}

export const migration: Migration = {
    id: 'agent-bot-approval-mode',
    title: 'agent_bots +approval_mode（project bot 审批挡覆盖：NULL 跟随全局 / auto / human）',
    plan: {
        from: 'agent_bots 无审批挡列（只能全局 + Work 级覆写）',
        to: 'agent_bots.approval_mode TEXT（project bot 级覆盖；存量 NULL = 跟随全局）',
        note: '只加列，不搬数据；可逆性：DROP COLUMN（本轮不删）',
        rows: (rt: MigrationRuntime) =>
            rt.hasTable('agent_bots')
                ? Number(
                      (
                          rt.db
                              .prepare("SELECT COUNT(*) AS n FROM agent_bots WHERE type = 'project' AND deleted_at IS NULL")
                              .get() as { n?: unknown } | undefined
                      )?.n ?? 0,
                  )
                : 0,
    },
    done: (rt) => !rt.hasTable('agent_bots') || hasColumn(rt, 'agent_bots', 'approval_mode'),
    up: (rt) => {
        rt.transaction(() => {
            if (!rt.hasTable('agent_bots')) {
                rt.log('agent-bot-approval-mode：agent_bots 不存在（跳过）');
                return;
            }
            if (hasColumn(rt, 'agent_bots', 'approval_mode')) {
                rt.log('agent-bot-approval-mode：approval_mode 已存在（跳过）');
                return;
            }
            rt.db.exec('ALTER TABLE agent_bots ADD COLUMN approval_mode TEXT');
            rt.log('agent-bot-approval-mode：agent_bots 加列 approval_mode TEXT（存量 NULL = 跟随全局）');
        });
    },
};
