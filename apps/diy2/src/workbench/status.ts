// status.ts —— 「所有房间」这一页的身份与地址（##43，2026-11-29）。
//
// 为什么给它一个真 page 而不是留在 Sheet 里：`docs/standards/design.md` §6.5 的硬规矩是
// **第三级必须是 page** —— 判据不是「占多大」，而是三件事：
//   · 可寻址（能贴给人：`/status/all`）
//   · 可刷新回来（关掉浏览器再开还在这一页）
//   · 可开第二个（两个标签页对照着看）
// Sheet 无论多大都缺这三样 —— 它只是「加强版第二级」。
//
// 与 `settings.ts` 同一套写法：页面身份与地址是**对外约定**（地址栏、标题栏那颗按钮、
// 四颗下拉里的「全部会话 ›」都指它），所以单独成文件，不从壳里现算。

import { addressOf, registerPage, type NavAddress } from '@diy-agent/entity-chat';

/** 页类型。地址第一段就是它：`/status/<段>` */
export const STATUS_PAGE = 'status';

/**
 * 页里的唯一一段。
 *
 * `parseAddress` 只认 `page + id` 两段，所以即使是单段页面也占一个 id —— 将来要分
 * 「只看等你回答」「只看出错」时，多一段就多一个常量，不用动壳。
 */
export const STATUS_SECTIONS = {
    all: { id: 'all', label: '所有房间', address: addressOf(STATUS_PAGE, 'all') },
} as const;

export type StatusSection = keyof typeof STATUS_SECTIONS;

/** 缺省段（标题栏那颗按钮、四颗下拉的「全部会话 ›」都落在这里） */
export const STATUS_ADDRESS = STATUS_SECTIONS.all.address;

export function statusAddressOf(section: StatusSection = 'all'): NavAddress {
    return STATUS_SECTIONS[section].address;
}

// 导入即生效（与 settings.ts 同一个约定）：谁引这份常量，谁就把这一页注册给地址体系。
// **忘了注册**的后果是 `navigate('/status/all')` 被判成坏地址、静默落回第一个房间。
registerPage(STATUS_PAGE);
