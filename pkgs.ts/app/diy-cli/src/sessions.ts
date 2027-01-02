// sessions.ts —— 会话数据的「不定期清理」命令（`diy sessions prune`）。
//
// 为什么不做定时任务：用户 2026-12-12 定的是「**不定期删除**」—— 删掉就不可恢复
// （thinking 只存在于 `bot_messages`，会话文件退役后没有第二份），所以删的动作必须是人
// 显式发起的一次操作，而不是藏在迁移、启动或后台任务里。
//
// 两类东西可清：
//   · `bot_messages` 里 `retired_at` 已标过的行（压缩后被替换掉的历史）—— 清完跑一次 VACUUM，
//     否则库文件只是「变大而不缩」；
//   · `sessions/*.jsonl`（升级前留下的历史备份）—— 运行时早已不读它们，纯粹是磁盘。

import { openDb } from '@diy-agent/sqlite';
import { readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { z } from 'zod';
import { RpcSchema } from '@diy-agent/rpc';
import { dbPathOf } from '@diy-agent/diy-runtime';

/** 库里还没有 `bot_messages`（新库 / 迁移未跑）：不算错误，跳过行清理 */
class NoTable extends Error {}

export const sessionsApi = RpcSchema.group({
    children: {
        sessions: RpcSchema.group({
            desc: '会话数据（bot_messages 上下文 + sessions/ 历史备份）',
            children: {
                prune: RpcSchema.unary({
                    desc:
                        '不定期清理：删掉 `retired_at` 早于 N 天的行 + （`--files --apply` 时）删掉历史 jsonl。' +
                        '\n\n**缺省只报告，不改库不删文件；加 `--apply` 才真的删（不可恢复：thinking 只在库里）**。例：' +
                        '`diy sessions prune --home ~/.diy --max-age-days 7`（只报告）/ ' +
                        '`diy sessions prune --home ~/.diy --max-age-days 30 --files --apply`（真删）',
                    input: {
                        home: z
                            .string({ error: '数据根必传：--home <dir>（生产：~/.diy）' })
                            .min(1, '数据根不能为空：--home <dir>（生产：~/.diy）')
                            .cliOption({ placeholder: 'dir', desc: '数据根（**必传**；核心没有缺省）' }),
                        db: z
                            .string()
                            .optional()
                            .cliOption({ placeholder: 'file', desc: '库文件（缺省 <home>/diy.db）' }),
                        maxAgeDays: z
                            .number({ error: '保留天数必传：--max-age-days <n>（0 = 全清）' })
                            .cliOption({ desc: '保留天数（**必传**；0 = 全清）' }),
                        files: z.boolean().default(false).cliOption({ desc: '连 `sessions/*.jsonl` 一起删（需 --apply）' }),
                        apply: z.boolean().optional().cliOption({
                            desc: '真的删库 + VACUUM（缺省只报告；不可恢复，必须显式）',
                        }),
                    },
                    output: z.unknown(),
                }),
            },
        }),
    },
});

export function sessionsHandlers(): {
    sessions: {
        prune: (req: {
            input: { home: string; db?: string; maxAgeDays: number; files: boolean; apply?: boolean };
        }) => unknown;
    };
} {
    return {
        sessions: {
            prune({ input }) {
                const home = input.home;
                const file = input.db ?? dbPathOf(home);
                // 默认只报告；写盘必须显式 `--apply`（default-params：破坏性命令不得缺省写）
                const dryRun = input.apply !== true;
                const cutoff = Date.now() - input.maxAgeDays * 24 * 60 * 60 * 1000;
                // openDb 默认 busy_timeout 5000（以前没设，撞锁即 SQLITE_BUSY）
                const db = openDb(file);
                let rows = 0;
                let bytesBefore = 0;
                let bytesAfter = 0;
                try {
                    // 新库 / 还没跑过迁移：没有这张表就没有可清的行（不报错，vacuum 也不做；
                    // 但历史文件照样按 `--files` 清）
                    const exists = db
                        .prepare("SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name='agent_session_messages'")
                        .get();
                    if (exists === undefined) throw new NoTable();
                    const count = db
                        .prepare('SELECT COUNT(*) AS n FROM agent_session_messages WHERE retired_at IS NOT NULL AND retired_at < ?')
                        .get(cutoff) as { n: number };
                    rows = count.n;
                    const size = db.prepare('PRAGMA page_count').get() as { page_count: number };
                    const page = db.prepare('PRAGMA page_size').get() as { page_size: number };
                    bytesBefore = size.page_count * page.page_size;
                    if (!dryRun && rows > 0) {
                        db.prepare('DELETE FROM agent_session_messages WHERE retired_at IS NOT NULL AND retired_at < ?').run(cutoff);
                        // 不 VACUUM 就只是「标记空页」：文件不会变小（删完立刻收缩，一次性命令不怕慢）
                        db.exec('VACUUM');
                    }
                    const after = db.prepare('PRAGMA page_count').get() as { page_count: number };
                    bytesAfter = after.page_count * page.page_size;
                } catch (error) {
                    if (!(error instanceof NoTable)) throw error;
                } finally {
                    db.close();
                }

                let files = 0;
                if (input.files) {
                    const dir = join(home, 'sessions');
                    let names: string[] = [];
                    try {
                        names = readdirSync(dir);
                    } catch {
                        names = [];
                    }
                    for (const name of names) {
                        if (!name.endsWith('.jsonl')) continue;
                        const path = join(dir, name);
                        const stat = statSync(path);
                        if (stat.mtimeMs >= cutoff) continue;
                        files += 1;
                        // sync-io-ok: 一次性命令（人主动跑），删的就是历史备份
                        if (!dryRun) rmSync(path, { force: true });
                    }
                }
                return {
                    dryRun,
                    keepDays: input.maxAgeDays,
                    retiredRows: rows,
                    sessionFiles: files,
                    dbBytes: { before: bytesBefore, after: bytesAfter },
                };
            },
        },
    };
}
