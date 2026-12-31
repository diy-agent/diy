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
            '**何时用**：记决策/踩坑/评审/进展/学到的东西（一句话一条，不记流水账）。' +
            '**workId 必填**（vars.works 条目的 id）；传 workitemId 就挂到那条 WorkItem 的决策里。',
        inputSchema: z.object({
            workId: z.string().min(1).describe('Work id（必填；vars.works 条目的 id）'),
            kind: z.enum(kinds).describe('日志种类'),
            text: z.string().min(1).describe('一句事件句（选了什么/为什么/代价）'),
            workitemId: z.string().optional().describe('可选：挂到哪条 WorkItem'),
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
