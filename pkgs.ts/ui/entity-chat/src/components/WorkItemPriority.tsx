// WorkItemPriority —— WorkItem 优先级（P0 最高 / P1 / P2 / P3 / 未设）的展示与选择（2026-12-30 Work #278）。
//
// 优先级挂在 **WorkItem** 上；**Work 级优先级 = 它的 WorkItems 的最大优先级投影**（不落列）。
// 这里只画「一条」的徽章 / 选择器 —— 两处（目标页 WorkItemBoardView、项目页左栏 + 详情对话框）共用一份。
import * as React from 'react';

import type { WorkItemPriority as Priority } from '@diy-agent/protocol';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@diy-agent/ui-shadcn';

export const WORK_ITEM_PRIORITIES: readonly Priority[] = ['P0', 'P1', 'P2', 'P3'];

/** 徽章色：P0 最醒目（destructive），逐级变淡；只用语义 / 调色板 token，不写任意色值 */
const TONE: Record<Priority, string> = {
    P0: 'border-destructive/50 text-destructive',
    P1: 'border-amber-500/50 text-amber-500',
    P2: 'border-sky-500/50 text-sky-500',
    P3: 'border-border text-muted-foreground',
};

/** 未设的哨兵值：Select 的 value 不能用 null */
const NONE = '__none__';

export function PriorityBadge({ priority, title }: { priority: Priority; title?: string }): React.JSX.Element {
    return (
        <span
            data-priority-badge={priority}
            title={title ?? `优先级 ${priority}（P0 最高）`}
            className={`shrink-0 rounded-full border px-1.5 text-xs ${TONE[priority]}`}
        >
            {priority}
        </span>
    );
}

/** 优先级选择器（未设 + P0~P3）。`null` = 未设；既是显示也是设置入口 */
export function PrioritySelect({
    value,
    onChange,
    disabled = false,
    ariaLabel = '优先级',
}: {
    value: Priority | null;
    onChange: (next: Priority | null) => void;
    disabled?: boolean;
    ariaLabel?: string;
}): React.JSX.Element {
    return (
        <Select
            items={[{ value: NONE, label: '未设' }, ...WORK_ITEM_PRIORITIES.map((p) => ({ value: p, label: p }))]}
            value={value ?? NONE}
            onValueChange={(next) => {
                const picked = String(next);
                onChange(picked === NONE ? null : (picked as Priority));
            }}
        >
            <SelectTrigger size="sm" className="w-20" aria-label={ariaLabel} disabled={disabled} data-priority-select>
                <SelectValue placeholder="未设" />
            </SelectTrigger>
            <SelectContent>
                <SelectItem value={NONE}>未设</SelectItem>
                {WORK_ITEM_PRIORITIES.map((p) => (
                    <SelectItem key={p} value={p}>
                        {p}
                    </SelectItem>
                ))}
            </SelectContent>
        </Select>
    );
}
