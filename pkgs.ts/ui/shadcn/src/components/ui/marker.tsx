// Marker —— 对话里的「一条横线 + 一句说明」（shadcn ai-elements base 的 marker / checkpoint）。
//
// 用户 2026-12-10：像「模型目录里没有 xxx」这种**系统信息**不该长成一条 bot 消息
// （不该有头像、不该有名字行），该是 checkpoint 那种横线分隔的特殊格式。
//
// 结构照官方 registry/bases/base/ui/marker.tsx + style-rhea 的 `.cn-marker*`：
//   · `separator`：两侧各一条 flex-1 的 1px 横线，内容居中
//   · `border`：只有下边框（用于段落之间的分隔）
//   · `default`：什么都没有，纯文字 + 图标（行内标记）

import * as React from 'react';

import { cn } from '../../lib/cn';

const MARKER_VARIANT: Record<'default' | 'separator' | 'border', string> = {
    default: '',
    separator: 'cn-marker-variant-separator',
    border: 'cn-marker-variant-border',
};

export function Marker({
    variant = 'default',
    className,
    ...props
}: React.ComponentProps<'div'> & { variant?: 'default' | 'separator' | 'border' }) {
    return (
        <div
            data-slot="marker"
            data-variant={variant}
            className={cn('cn-marker group/marker relative flex w-full items-center', MARKER_VARIANT[variant], className)}
            {...props}
        />
    );
}

export function MarkerIcon({ className, ...props }: React.ComponentProps<'span'>) {
    return <span data-slot="marker-icon" aria-hidden="true" className={cn('cn-marker-icon shrink-0', className)} {...props} />;
}

export function MarkerContent({ className, ...props }: React.ComponentProps<'div'>) {
    return <div data-slot="marker-content" className={cn('cn-marker-content', className)} {...props} />;
}
