// CostAlertBanner —— 标题栏下方的横幅：本房间出现「我们破坏缓存（bug）」时抬头可见。
//
// 2026-12-21 用户：这类错误以前只是输入框花费 chip 上的一个小红点，太隐蔽 ——
// 要升级成标题栏下的横幅式错误提示（与「模型配置不全」/ 恢复提示同一位置）。
//
// 只在 `bug.n > 0` 时出现（`self` 归因 = 我们改了缓存前缀、没有已登记换段；
// 服务商侧丢缓存是 warn，不上横幅）。计数由服务端按**当前版本**收敛：
// 升级后旧版本的 bug 不再持续报警。
//
// 2026-12-30 #272：面板从弹窗改成真 page（`/cost/chat/<chatId>`），按钮改成导航。

import { CircleAlert } from 'lucide-react';
import * as React from 'react';

import { moneyText } from '@diy-agent/chat-core';
import { Button } from '@diy-agent/ui-shadcn';
import { addressOf } from '../address';
import type { Chat } from '../model';
import { navigate } from '../store';
import { useCostAlert } from './cost-alert';

export function CostAlertBanner({ chat }: { chat: Chat }): React.ReactNode {
    const alert = useCostAlert(chat);
    if (alert === null || alert.bug.n === 0) return null;
    const n = alert.bug.n;
    const wasted = alert.bug.wasted;
    return (
        <div
            className="flex flex-wrap items-baseline gap-x-3.5 gap-y-1 border-b border-destructive/30 bg-destructive/10 px-3 py-1.5 text-xs leading-relaxed text-destructive"
            role="alert"
            data-testid="cost-bug-banner"
        >
            <span className="inline-flex items-center gap-1 font-semibold">
                <CircleAlert className="size-3.5 shrink-0" aria-hidden="true" />
                我们破坏缓存 {String(n)} 次（bug）
            </span>
            <span>本会话缓存前缀被我们意外改动 {String(n)} 次，多付 {moneyText(wasted)}</span>
            <span className="text-destructive/80">请升级到最新版本；仍出现就报给开发者</span>
            <Button
                variant="outline"
                size="xs"
                className="border-destructive/45 bg-destructive/15 font-semibold text-foreground hover:bg-destructive/25"
                onClick={() => navigate(addressOf('cost', `chat:${chat.id}`))}
            >
                看花费分析 →
            </Button>
        </div>
    );
}
