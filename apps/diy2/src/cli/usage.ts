// usage.ts —— 用量花费的命令出口（`diy2 usage summary`）。
//
// 唯一的数据来源是 entity-runtime 的 `usageSummary`（只读 `turn_settlements.cost`）——
// 与看板、结算行**同一份数**。这里不再计价，也不在 CLI 里另算一遍比例。
//
// 为什么做成 CLI 而不是只给 UI：看板回答「今天花了多少」，脚本要回答「这个月总共多少」；
// 两者读同一份聚合，输出形态不同而已。`--json` 用全局选项（所有命令都有）。
//
// 缺省 `--by day`：看花销最常问的是「按天」。日期参数是**本地日**（含 from、不含 to），
// 与看板的天分桶同一个时区口径。

import { DatabaseSync } from 'node:sqlite';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { z } from 'zod';
import { RpcSchema } from '@diy-agent/rpc';

import { usageSummary, type UsageGroup } from '@diy-agent/entity-runtime';

const GROUP_VALUES = ['day', 'model', 'room', 'bot'] as const satisfies readonly UsageGroup[];

/** `YYYY-MM-DD` → 本地日零点（epoch 毫秒）；格式不对直接报错，不悄悄当今天 */
function localDayStart(day: string): number {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
    if (match === null) throw new Error(`usage: 日期要写成 YYYY-MM-DD，收到「${day}」`);
    const at = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
    return at.getTime();
}

export const usageApi = RpcSchema.group({
    children: {
        usage: RpcSchema.group({
            desc: '用量花费（只读 turn_settlements.cost，与看板同一份数）',
            children: {
                summary: RpcSchema.unary({
                    desc:
                        '用量花费汇总。按天 / 模型 / 房间 / bot 分桶；无价轮单列 `unpricedTurns`（不当 0）。' +
                        '\n\n例：`diy2 usage summary --by day --from 2026-11-01` / `diy2 usage summary --by model --json`',
                    input: {
                        home: z
                            .string()
                            .optional()
                            .cliOption({ placeholder: 'dir', desc: '数据根（缺省 ~/.diy2）' }),
                        db: z
                            .string()
                            .optional()
                            .cliOption({ placeholder: 'file', desc: '库文件（缺省 <home>/diy2.db）' }),
                        by: z.enum(GROUP_VALUES).default('day').cliOption({ desc: '分桶维度（缺省 day）' }),
                        from: z
                            .string()
                            .optional()
                            .cliOption({ placeholder: 'YYYY-MM-DD', desc: '起始日（含，缺省不限）' }),
                        to: z
                            .string()
                            .optional()
                            .cliOption({ placeholder: 'YYYY-MM-DD', desc: '结束日（不含，缺省不限）' }),
                    },
                    output: z.unknown(),
                }),
            },
        }),
    },
});

export function usageHandlers(): {
    usage: {
        summary: (req: {
            input: { home?: string; db?: string; by: UsageGroup; from?: string; to?: string };
        }) => unknown;
    };
} {
    return {
        usage: {
            summary({ input }) {
                const home = input.home ?? join(homedir(), '.diy2');
                const file = input.db ?? join(home, 'diy2.db');
                // 只读打开：这个命令一个字都不该改库（也避免和实例抢写锁）
                const db = new DatabaseSync(file, { readOnly: true });
                try {
                    return usageSummary(db, {
                        groupBy: input.by,
                        ...(input.from === undefined ? {} : { from: localDayStart(input.from) }),
                        ...(input.to === undefined ? {} : { to: localDayStart(input.to) }),
                    });
                } finally {
                    db.close();
                }
            },
        },
    };
}
