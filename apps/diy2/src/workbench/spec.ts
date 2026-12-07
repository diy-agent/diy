// spec.ts —— 「工作流定义」页的身份与地址（2026-12-06，u154/u155）。
//
// 与 workflow / usage / settings 同一套写法：页面身份与地址是**对外约定**
// （地址栏、链接、侧栏入口都指它），单独成文件，不从壳里现算。
//
// 为什么单独一页而不是塞进工作流 run 页：
//   1. spec 是**定义**，run 是**实例**。看定义不该先进某条 run 再找入口。
//   2. 可寻址：`/spec/<specId>` 能贴给人（「你看这份定义」）。
//   3. 可刷新回来 —— 正在改一份 spec 时刷新页不该丢掉当前这一份。

import { addressOf, registerPage, type NavAddress } from '@diy-agent/entity-chat';

/** 页类型。地址第一段就是它：`/spec[/<specId>]` */
export const SPEC_PAGE = 'spec';

/** 某份 spec 的地址；不给 id = 列表（落到第一份） */
export function specAddressOf(specId = ''): NavAddress {
    return addressOf(SPEC_PAGE, specId);
}

// 导入即生效（与 workflow/settings 同一约定）：谁引这份常量，谁就把这一页注册给地址体系。
// 忘了注册的后果：`navigate('/spec/x')` 被判成坏地址、静默落回第一个房间。
registerPage(SPEC_PAGE);
