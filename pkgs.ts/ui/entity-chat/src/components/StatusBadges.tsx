// StatusBadges.tsx —— 状态图标角上那几颗**附着的小图**（任务图标 / 标题栏总活动图标 / 全局助手头像共用一份）。
//
// 以前三处各画各的：任务行写一遍 HelpCircle + 蓝点，标题栏那颗写一遍（位置与形状不同），
// 全局助手头像没有。用户 2026-12-24（批 26）：颜色、附着的小图都要一致，只有主图标不一样。
//
// 位置固定（调用方把主图标放进 `relative inline-flex` 容器里）：
//   · 问号 = 有提问等你答（右上角，天蓝）
//   · 未读 = 有未读条数（右下角，蓝底白字；与 ? 错开，两个同时有都能看见）
//   · 铅笔 = 有未提交草稿（左下角，琥珀）

import { CircleHelp, Pencil } from 'lucide-react';
import * as React from 'react';

/** 有提问等你答：任务图标 / 标题栏总活动图标 / 助手头像右上角那颗 `?` */
export function PendingAskBadge({ title, className = '' }: { title?: string; className?: string }): React.JSX.Element {
    return (
        <span title={title} aria-label="有提问等你回答" className={`absolute -top-1 -right-1 ${className}`}>
            <CircleHelp className="size-3.5 rounded-full bg-sidebar text-sky-500" strokeWidth={2.5} aria-hidden />
        </span>
    );
}

/** 有未读：蓝底白字的条数徽标（超过 99 写 99+）；字号 / 灰与侧栏任务图标那颗同源（原 ChatRow 里那份） */
const UNREAD_BADGE_CLASS = 'absolute -right-1.5 -bottom-1 inline-flex min-w-3 items-center justify-center rounded-full bg-blue-500 px-1 text-[9px] font-medium leading-3 text-white'; // ui-token-ok: 未读徽标与侧栏任务图标同一套（原 ChatRow 里的同一颗）

export function UnreadBadge({ count, className = '' }: { count: number; className?: string }): React.JSX.Element {
    return (
        <span title={`${count} 条未读`} aria-label="有未读消息" className={`${UNREAD_BADGE_CLASS} ${className}`}>
            {count > 99 ? '99+' : count}
        </span>
    );
}

/** 有未提交草稿：左下角一颗小铅笔（与任务行的琥珀草稿点在同一个含义上） */
export function DraftBadge({ title = '有未提交的草稿', className = '' }: { title?: string; className?: string }): React.JSX.Element {
    return (
        <span
            title={title}
            aria-label="有未提交的草稿"
            className={`absolute -bottom-1 -left-1 flex size-3.5 items-center justify-center rounded-full bg-card text-amber-500 ${className}`}
        >
            <Pencil className="size-3" strokeWidth={2.2} aria-hidden />
        </span>
    );
}
