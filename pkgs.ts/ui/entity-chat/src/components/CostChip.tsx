// CostChip.tsx —— 「金额」入口（u68）：原输入框底栏花费 chip 与标题栏金额入口合并后的面板。
//
// 2026-12-24 用户：金额面板与标题栏金额合并，显示多个 tab（当前会话 / 全部会话 / 全局助手）；
// 自动识别当前会话，全局性对话（全局助手）单独列一个 tab。
//
// 分析面板本体在新包 `@diy-agent/cost-monitor`，这里只负责：
//   · 用当前地址/房间列表自动识别当前会话（不在房间页时默认「全部会话」档）；
//   · 铺满窗口的弹层（四边留 8px 窄边，与合并前一致）。
// 口径与上下文面板同一份实现（`chat-core` 的 `sessionCostOf`）；告警红/黄点仍在
// `CostAlertBanner`（标题栏下方横幅）上，数据入口同 `/api/cost/analysis`。

import * as React from 'react';

import { CostMonitorPanel } from '@diy-agent/cost-monitor';
import { Dialog, DialogContent } from '@diy-agent/ui-shadcn';

import { useAddress, useChats } from '../store';

export function CostPanel({ onClose }: { onClose: () => void }): React.ReactNode {
    const { id } = useAddress();
    const chats = useChats();
    // 地址指向的房间才当「当前会话」；设置/用量页等非房间地址按「全部会话」起步
    const chatId = chats.some((item) => item.id === id) ? id : '';
    return (
        <Dialog
            open
            onOpenChange={(next) => {
                if (!next) onClose();
            }}
        >
            <DialogContent
                showCloseButton={false}
                className="top-2 right-2 bottom-2 left-2 flex h-auto w-auto max-w-none translate-x-0 translate-y-0 gap-0 overflow-hidden rounded-lg p-0 sm:max-w-none"
            >
                <CostMonitorPanel
                    chatId={chatId}
                    initialScope={chatId === '' ? 'all' : 'chat'}
                    onClose={onClose}
                />
            </DialogContent>
        </Dialog>
    );
}
