import type { Migration } from './types.js';

/**
 * 会话存储退役（2026-11-29）：`session_state.entries` / `sessions/*.json` → `.jsonl`。
 *
 * 为什么要做成迁移而不是 `openStore` 里的隐式步骤：
 *   · 它会**删文件 + DROP TABLE**，必须有迁移页的备份 / 校验 / 失败回滚兜底；
 *   · 一次性历史转换，迁过就该记账（`schema_migrations`），不能每次启动重扫；
 *   · 由人挑时间在迁移页做（迁移进程独占库，VACUUM 也在它之后做）。
 *
 * 幂等：已存在 `.jsonl` 的会话跳过；写成功才删对应 `.json`；坏 JSON 留 `.broken`；
 * 写失败抛错 → 迁移事务回滚 + 迁移子进程恢复备份。
 */
export const migration: Migration = {
    id: 'session-storage',
    title: '会话存储：session_state / .json → sessions/*.jsonl',
    plan: {
        from: 'session_state.entries + sessions/*.json',
        to: 'sessions/<room>__<bot>.jsonl（append-only checkpoint）',
        note: '正文出库；旧表 DROP、旧 .json 清理；之后 VACUUM 才把空间还给文件系统',
        rows: (rt) => {
            const { rows, files } = rt.sessionStorage.legacyCount();
            return rows + files;
        },
        detail: (rt) => {
            const { rows, files } = rt.sessionStorage.legacyCount();
            if (rows + files === 0) return '没有需要迁移的会话';
            return `表内 ${String(rows)} 份 + 文件 ${String(files)} 份`;
        },
    },
    done: (rt) => !rt.hasTable('session_state'),
    up: (rt) => {
        const stats = rt.sessionStorage.migrate();
        rt.log(
            `会话迁到 .jsonl：${String(stats.migrated)} 份` +
                (stats.skipped > 0 ? `；跳过 ${String(stats.skipped)} 份` : '') +
                (stats.dropped ? '；旧表已删除' : ''),
        );
    },
};
