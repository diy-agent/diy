// cost.ts —— 「花费分析」页的身份与地址（#272）。
//
// 与 usage.ts / status.ts 同一套写法：页面身份与地址是**对外约定**（地址栏、标题栏金额入口、
// 告警横幅「看花费分析 →」都指它），所以单独成文件，不从壳里现算。
//
// 为什么是**真 page** 而不是弹窗（docs/standards/design.md §6.5 的判据）：
//   · 可寻址（`/cost/all` / `/cost/global` / `/cost/chat/<chatId>`，能贴给人）
//   · 可刷新回来（关掉浏览器再开还在这一页）
//   · 可开第二个（两个标签页，一个看当前会话、一个看全部会话）
//
// 地址形状（`addressOf('cost', 'chat:<chatId>')` 由 formatId 拆成两段 `/cost/chat/<chatId>`）：
//   /cost/all             全部会话（缺省）
//   /cost/global          全局助手（page-assistant 会话）
//   /cost/chat/<chatId>   当前会话（进入时从房间页带过来）

import { addressOf, registerPage, type NavAddress } from '@diy-agent/entity-chat';

/** 页类型。地址第一段就是它：`/cost/<段>` */
export const COST_PAGE = 'cost';

/** 花费分析的三个档位（与 CostMonitorPanel 的 scope 同口径） */
export type CostScope = 'chat' | 'all' | 'global';

/** 地址解出来的状态：档位 + 当前会话档的 chatId（非 chat 档为空串） */
export interface CostAddressState {
    readonly scope: CostScope;
    readonly chatId: string;
}

/** 地址 id → 状态。认不得的 id 落回 `all`（地址是用户能改的输入，不抛） */
export function costStateOf(id: string): CostAddressState {
    if (id === 'global') return { scope: 'global', chatId: '' };
    if (id.startsWith('chat:')) {
        const chatId = id.slice('chat:'.length);
        if (chatId !== '') return { scope: 'chat', chatId };
    }
    return { scope: 'all', chatId: '' };
}

/** 状态 → 地址（chat 档缺 chatId 时退回 all） */
export function costAddressOf(state: CostAddressState): NavAddress {
    if (state.scope === 'chat' && state.chatId !== '') return addressOf(COST_PAGE, `chat:${state.chatId}`);
    return addressOf(COST_PAGE, state.scope === 'global' ? 'global' : 'all');
}

/** 缺省地址（没有房间可归属时落在这里） */
export const COST_ADDRESS = addressOf(COST_PAGE, 'all');

// 导入即生效：谁引这份常量，谁就把这一页注册给地址体系。
registerPage(COST_PAGE);
