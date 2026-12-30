// CostView.tsx —— 花费分析页（/cost/<scope>）的宿主侧装配（#272）。
//
// 面板本体在 `@diy-agent/cost-monitor`（不依赖工作台地址）；这里只做一件事：
// 把地址（`all` / `global` / `chat:<chatId>`）翻成面板的 scope/chatId，
// 并把面板里的 tab 切换写回地址（切 tab = 导航 → 可后退、可刷新、可贴链接）。

import * as React from 'react';

import { CostMonitorPanel } from '@diy-agent/cost-monitor';
import { navigate, useAddress, useChats } from '@diy-agent/entity-chat';

import { costAddressOf, costStateOf, type CostScope } from './cost';

export function CostView(): React.ReactNode {
    const address = useAddress();
    const chats = useChats();
    const state = costStateOf(address.id);
    // 当前会话档一定带 chatId（地址里没带就退回「全部会话」）；其它档传空串（面板不拉 chat 范围）
    const chatId = state.scope === 'chat' ? state.chatId : '';
    const scope: CostScope = state.scope === 'chat' && chatId === '' ? 'all' : state.scope;

    const onScopeChange = React.useCallback(
        (next: CostScope): void => {
            if (next === 'all' || next === 'global') {
                navigate(costAddressOf({ scope: next, chatId: '' }));
                return;
            }
            const target = state.chatId !== '' ? state.chatId : (chats[0]?.id ?? '');
            navigate(target === '' ? costAddressOf({ scope: 'all', chatId: '' }) : costAddressOf({ scope: 'chat', chatId: target }));
        },
        [state.chatId, chats],
    );

    return <CostMonitorPanel chatId={chatId} scope={scope} onScopeChange={onScopeChange} />;
}
