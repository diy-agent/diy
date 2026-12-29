// tools/artifacts.ts —— `work_artifact`：让模型**显式**维护工作产物清单（挂 / 改 / 删）。
//
// ── 为什么需要这条出口 ──
// 落消息时宿主会自动扫地址（`db.appendItem` → `recordArtifacts`），但那条路只认
// 「那一刻有 `doing` 的WorkItem」：实测 106 条产物里 **83 条落在任务级**（`workitem_id = ''`），
// 对不上具体WorkItem。更要紧的是**改不了**：用户说「这个 lab 换端口了」「麻烦更新产物链接」
// 「这条其实是那条WorkItem的产物」时，模型只能在正文里答应一声 —— 正文会被压缩摘要改写，
// 账本里那行还是旧地址，明天照样点不开。
//
// ── 语义 ──
//   · `attach` —— 明确归属（可给 workitem / kind / label）；同一地址已存在则就地更新
//   · `update` —— 换地址（旧的作废）/ 改显示名 / 改归属 / 标 `gone`（服务停了）或救活
//   · `drop`   —— 认错了、要彻底删（服务只是停了请用 `update status=gone`，删了就查不到历史）
//
// 三个动作都返回改后的那一条（或 null / false），让模型能核对「改的是不是这条」。

import { tool } from 'ai';
import { z } from 'zod';

import type { ArtifactKind } from '@diy-agent/work';
import type { ArtifactHost } from '@diy-agent/work-contracts';

// 宿主端口（ArtifactHost）的契约真源在 @diy-agent/work-contracts；这里只 re-export 方便调用方
export type { ArtifactHost };

/**
 * 产物种类清单（宿主注入：`@diy-agent/work` 的 `ARTIFACT_KINDS`）——
 * 工具包不再从域包值导入枚举（审计 ②「4 个域值导入去值依赖」）。
 */
export type ArtifactKindList = readonly [ArtifactKind, ...ArtifactKind[]];

const ACTIONS = ['attach', 'update', 'drop'] as const;

export function workArtifactTool(host: ArtifactHost, kinds: ArtifactKindList) {
    return tool({
        description:
            '**何时用**：用户说「这条是 X 的产物」「地址换了」「更新一下产物链接」，或你要挂 / 改产物时用。' +
            '**workId 必填**（取自 `vars.works` 条目里的 id）—— 没有默认 Work。' +
            '维护这个任务的**工作产物清单**（lab 地址 / 阶段文档 / PR / 截图）。' +
            '落消息时宿主会自动认一批，但**归属经常落不到具体WorkItem上**（实测 83/106 落在任务级）；' +
            '用户说「这条是 X 的产物」「lab 换端口了」「更新一下产物链接」时，用这个工具改，**不要只在正文里答应**。' +
            'action=attach 挂一条（可指定 workitem / kind / label；同地址已存在则就地更新）；' +
            'update 换地址或改名或改归属，服务停了用 status=gone（**别删**，删了历史就查不到）；' +
            'drop 只在「认错了、这不是产物」时用。',
        inputSchema: z.object({
            workId: z.string().min(1).describe('Work id（必填；取自上下文 vars.works 条目里的 id）'),
            action: z.enum(ACTIONS).describe('attach=挂/更新一条；update=改已有那条；drop=删掉（认错了才用）'),
            url: z.string().min(1).describe('产物地址（update / drop 时是**现在**账本里的那个地址）'),
            newUrl: z.string().optional().describe('update 用：换成这个新地址（旧地址作废）'),
            kind: z
                .enum(kinds)
                .optional()
                .describe('产物种类：service=lab/staging 地址、doc=阶段文档、evidence=PR/commit、image、report、link'),
            label: z.string().optional().describe('文件名类的短标签（不给就从地址里取）'),
            title: z
                .string()
                .optional()
                .describe(
                    '**一句话短描述**（≤40 字，说清这条是干啥的，如「四状态 UI：执行中/暂停/会议/完成」）—— 界面主要显示它',
                ),
            workitem: z.string().optional().describe('挂到哪条WorkItem/目标（账本条目 id）；不给 = 任务级（整个任务共用）'),
            status: z.enum(['live', 'gone']).optional().describe('update 用：gone = 服务停了 / 文件没了'),
        }),
        execute: async ({ workId, action, url, newUrl, kind, label, title, workitem, status }) => {
            const chatId = await host.workIdOf(workId);
            if (action === 'attach') {
                // 2026-11-30 用户裁：产物必须属于一个目标/WorkItem（全局产物会越积越多，没人清理）。
                if (workitem === undefined || workitem === '') {
                    return {
                        ok: false,
                        error: '产物必须挂在某个目标/WorkItem下：传 workitem（账本条目 id）。不确定挂哪条就先 workitem_list / 看 vars.works，别挂成任务级。',
                    };
                }
                const row = await host.store.attachArtifact(chatId, {
                    url,
                    ...(kind === undefined ? {} : { kind }),
                    ...(label === undefined ? {} : { label }),
                    ...(title === undefined ? {} : { title }),
                    workItemId: workitem,
                });
                return {
                    ok: true,
                    artifact: { kind: row.kind, url: row.url, title: row.title, label: row.label, workitem: row.workItemId },
                    note: row.workItemId === '' ? '已记成任务级（整个任务共用）' : `已挂到 ${row.workItemId}`,
                };
            }
            if (action === 'update') {
                const changed = await host.store.updateArtifact(chatId, {
                    url,
                    ...(newUrl === undefined || newUrl === '' ? {} : { newUrl }),
                    ...(label === undefined ? {} : { label }),
                    ...(title === undefined ? {} : { title }),
                    ...(workitem === undefined ? {} : { workItemId: workitem }),
                    ...(status === undefined ? {} : { status }),
                });
                if (!changed)
                    return { ok: false, error: `这个任务里没有地址 ${url} 的产物（先用 artifact attach 挂一条）` };
                const rows = (await host.store.listArtifacts(chatId)).filter((row) => row.url === (newUrl ?? url));
                return {
                    ok: true,
                    artifact:
                        rows[0] === undefined
                            ? null
                            : { url: rows[0].url, label: rows[0].label, workitem: rows[0].workItemId, status: rows[0].status },
                };
            }
            const dropped = await host.store.dropArtifact(chatId, url);
            return dropped ? { ok: true } : { ok: false, error: `这个任务里没有地址 ${url} 的产物` };
        },
    });
}

/** 给提示词用的一句话（与工具描述同一口径，别两处各写一套） */
export const ARTIFACT_TOOL_HINT =
    '用户说「更新产物链接 / 这个地址换了 / 这条是某条WorkItem的产物」时，用 `work_artifact` 工具改账本里的那条，' +
    '不要只在正文里答应（正文会被压缩改写，账本里还是旧地址）。';

export type { ArtifactKind };
