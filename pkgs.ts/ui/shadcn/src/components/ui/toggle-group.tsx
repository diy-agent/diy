import * as React from 'react';
import { Toggle as TogglePrimitive } from '@base-ui/react/toggle';
import { ToggleGroup as ToggleGroupPrimitive } from '@base-ui/react/toggle-group';
import { cn } from '../../lib/cn';

/**
 * 分段选择（官方 shadcn / base-ui 的 ToggleGroup）。
 *
 * 与 RadioGroup 的区别：它长得像一排按钮，选中态用**底色**表达 —— 比一排 outline 按钮
 * 里换 variant 清楚得多（2026-12-05 用户：打回目标看不清选中了哪个）。
 */
function ToggleGroup({ className, ...props }: ToggleGroupPrimitive.Props) {
    return (
        <ToggleGroupPrimitive
            data-slot="toggle-group"
            className={cn('flex w-fit flex-wrap items-center gap-1 rounded-lg', className)}
            {...props}
        />
    );
}

function ToggleGroupItem({ className, ...props }: TogglePrimitive.Props) {
    return (
        <TogglePrimitive
            data-slot="toggle-group-item"
            className={cn(
                'inline-flex h-7 shrink-0 items-center justify-center rounded-md border border-input px-2.5 text-xs whitespace-nowrap transition-colors outline-none',
                'hover:bg-muted focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50',
                'data-[pressed]:border-primary data-[pressed]:bg-primary data-[pressed]:text-primary-foreground',
                'disabled:pointer-events-none disabled:opacity-50',
                className,
            )}
            {...props}
        />
    );
}

export { ToggleGroup, ToggleGroupItem };
