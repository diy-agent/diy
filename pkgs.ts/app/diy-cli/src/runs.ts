// src/cli/runs.ts —— 运行产物目录（`<home>/runs/`）的维护命令。
//
// 今天只有一个真命令：`offload` —— 把库里超阈值的工具输出正文搬到 `runs/tool/…`。
// 为什么做成 CLI 而不是「启动时自动跑」：145MB 里 31 条要搬 59MB，跑起来要几秒，
// 而且改的是历史条目 —— 放进 `createDiyApp` 的同步装配段就是拿启动时间换库体积。
// 运维动作就该由人挑时间做（`diy stop` → `diy runs offload` → `diy web`）。
//
// 缺省只统计「会搬多少条 / 多少 MB」，一个字不改；真搬必须显式 `--apply`（default-params P0）。

import { openDb } from '@diy-agent/sqlite';

import { z } from 'zod';
import { RpcSchema } from '@diy-agent/rpc';

import { offloadExistingToolOutputs } from '@diy-agent/entity-runtime';
import { dbPathOf } from '@diy-agent/diy-runtime';

const OffloadStats = z.object({
    scanned: z.number(),
    offloaded: z.number(),
    alreadyOffloaded: z.number(),
    stayed: z.number(),
    failed: z.number(),
    bytesMoved: z.number(),
    /** true = 只统计（缺省），没改库没写盘；`--apply` 才为 false */
    dryRun: z.boolean(),
});

export const runsApi = RpcSchema.group({
    children: {
        runs: RpcSchema.group({
            desc:
                '运行产物（`<home>/runs/`：工具输出 / 作业日志）的维护。' +
                '\n\n**存量库第一次瘦身 → `diy runs offload --home ~/.diy` 看会搬多少，确认后加 `--apply` 真跑**；' +
                '跑完 `VACUUM` 才把空间还给文件系统。',
            children: {
                offload: RpcSchema.unary({
                    desc:
                        '把库里超过 64KB 的工具输出正文搬到 `<home>/runs/tool/<日>/<房间>/<callId>.txt`，' +
                        '条目改写为 `data.output` 引用（幂等：重跑只搬新的）。' +
                        '\n\n**缺省只统计（不改库、不写盘）；加 `--apply` 才真的搬**',
                    input: {
                        home: z
                            .string({ error: '数据根必传：--home <dir>（生产：~/.diy）' })
                            .min(1, '数据根不能为空：--home <dir>（生产：~/.diy）')
                            .cliOption({ placeholder: 'dir', desc: '数据根（**必传**；核心没有缺省）' }),
                        db: z
                            .string()
                            .optional()
                            .cliOption({ placeholder: 'file', desc: '库文件（缺省 <home>/diy.db）' }),
                        apply: z.boolean().optional().cliOption({
                            desc: '真的搬（改库 + 写盘）；缺省只统计',
                        }),
                    },
                    output: OffloadStats,
                }),
            },
        }),
    },
});

export function runsHandlers(): {
    runs: {
        offload: (req: { input: { home: string; db?: string; apply?: boolean } }) => z.infer<typeof OffloadStats>;
    };
} {
    return {
        runs: {
            offload({ input }) {
                const home = input.home;
                const file = input.db ?? dbPathOf(home);
                // 默认只统计；真搬必须显式 `--apply`（default-params：写盘不得缺省）
                const dryRun = input.apply !== true;
                // openDb 默认 busy_timeout 5000：在线跑（实例还开着）时最多等 5s 拿写锁，不当场 SQLITE_BUSY
                const db = openDb(file);
                try {
                    return { ...offloadExistingToolOutputs(db, { dataRoot: home, dryRun }), dryRun };
                } finally {
                    db.close();
                }
            },
        },
    };
}
