// workflow.ts —— 「工作流」这一页的身份与地址（2026-12-02）。
//
// 用户 2026-12-02 定：盒流 UI 做**独立路由** `/workflow/:id`，不塞进任务房。
// 与 settings / status / usage 同一套写法：页面身份与地址是对外约定（地址栏、链接、
// 侧栏入口都指它），单独成文件，不从壳里现算。
//
// 地址里的 id 是 `workflow_runs.id`（`wf-xxxx`）。这一页现在接静态数据，
// 后端接上后 `useAddress().id` 直接就是 runId。

import { addressOf, registerPage, type NavAddress } from '@diy-agent/entity-chat';

/** 页类型。地址第一段就是它：`/workflow/<runId>` */
export const WORKFLOW_PAGE = 'workflow';

/** 某个 run 的地址；没给 id = 页的默认入口（壳会落到演示数据） */
export function workflowAddressOf(runId = ''): NavAddress {
    return addressOf(WORKFLOW_PAGE, runId);
}

// 导入即生效（与 settings/status 同一个约定）：谁引这份常量，谁就把这一页注册给地址体系。
// 忘了注册的后果：`navigate('/workflow/x')` 被判成坏地址、静默落回第一个房间。
registerPage(WORKFLOW_PAGE);
