// usage.ts —— 「用量花费」页的身份与地址（##49，2026-11-30）。
//
// 与 `status.ts` 同一套写法：页面身份与地址是**对外约定**（地址栏、标题栏那颗按钮都指它），
// 所以单独成文件，不从壳里现算。
//
// 为什么是**真 page** 而不是 Sheet / 面板（docs/standards/design.md §6.5 的判据）：
//   · 可寻址（`/usage/all`，能贴给人）
//   · 可刷新回来（关掉浏览器再开还在这一页）
//   · 可开第二个（两个标签页，一个按天看、一个按模型看）
//
// 数据与 `diy2 usage summary` **同一份数**（都走 entity-runtime 的 `usageSummary`）。

import { addressOf, registerPage, type NavAddress } from '@diy-agent/entity-chat';

/** 页类型。地址第一段就是它：`/usage/<段>` */
export const USAGE_PAGE = 'usage';

/** 页里的唯一一段（单段页面也占一个 id —— 将来要分「只看模型 / 只看房间」时多一段就多一个常量） */
export const USAGE_SECTIONS = {
    all: { id: 'all', label: '用量花费', address: addressOf(USAGE_PAGE, 'all') },
} as const;

export type UsageSection = keyof typeof USAGE_SECTIONS;

/** 缺省段（标题栏那颗按钮落在这里） */
export const USAGE_ADDRESS = USAGE_SECTIONS.all.address;

export function usageAddressOf(section: UsageSection = 'all'): NavAddress {
    return USAGE_SECTIONS[section].address;
}

// 导入即生效：谁引这份常量，谁就把这一页注册给地址体系。
registerPage(USAGE_PAGE);
