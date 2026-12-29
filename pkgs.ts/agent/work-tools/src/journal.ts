// tools/journal.ts —— 任务日志工具：让 agent 自己把决策 / 踩坑 / 评审记下来。
//
// 为什么是工具而不是让模型在正文里说：journal 是 append-only 的结构化事件句，
// 面板按 kind 展示、变量树按 journal 单元投递；正文里的「我决定…」会被压缩摘要
// 当人话改写，事后查不到「当时为什么这么定」。

import { tool } from 'ai';
import { z } from 'zod';

import type { JournalKind } from '@diy-agent/work-contracts';

/**
 * 日志种类清单（宿主注入：`@diy-agent/work-contracts` 的 `JOURNAL_KINDS`）。
 *
 * 工具包不再从域包值导入枚举（审计 ②「4 个域值导入去值依赖」）：枚举的真源仍在
 * entity-runtime/db.ts（落库校验也用它），这里只要宿主把同一份传进来。
 */
export type JournalKindList = readonly [JournalKind, ...JournalKind[]];

export function journalTool(
    onJournal: (input: {
        workId: string;
        kind: JournalKind;
        text: string;
        workitemId?: string;
    }) => void | Promise<void>,
    kinds: JournalKindList,
) {
    return tool({
        description:
            '**何时用**：要留下决策 / 踩坑 / 评审结论 / 进展 / 学到的东西时用。' +
            '**workId 必填**（取自 `vars.works` 条目里的 id）—— 没有默认 Work。' +
            '记一条任务日志（append-only，一句话一条，不记流水账）：' +
            'decision=定了什么（含改了主意）/ pitfall=踩了什么坑 / review=评审结论 / progress=里程碑或卡点（一句话，不写流水账） / learn=学到什么。' +
            '批上的 `memo` 已删（2026-12-22）—— 要记下来的是非一律写这里。' +
            '如果这条讲的是**某条WorkItem**（尤其 decision：这条WorkItem怎么定的、为什么），传 `workitemId` 挂上去 —— ' +
            '界面上它就出现在那条WorkItem的「决策」里，不用另开一份决策清单。',
        inputSchema: z.object({
            workId: z.string().min(1).describe('Work id（必填；取自上下文 vars.works 条目里的 id）'),
            kind: z.enum(kinds).describe('日志种类'),
            text: z.string().min(1).describe('一句事件句（「选了什么 / 为什么 / 代价」）'),
            workitemId: z.string().optional().describe('可选：这条日志属于哪条WorkItem（账本条目的 id）'),
        }),
        execute: async ({ workId, kind, text, workitemId }) => {
            await onJournal({
                workId,
                kind,
                text,
                ...(workitemId === undefined || workitemId === '' ? {} : { workitemId }),
            });
            return { ok: true };
        },
    });
}
