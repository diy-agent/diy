// WorkModeChip —— 输入框底栏的「工作方式」选择（普通对话 / Agent 开发·自我复审 …）。
//
// 它在输入框内、底栏第一位：只改**发出去的那条消息的文本**（把工作规范接在用户原文后面，
// 见 `workModes.ts`）—— 后端 / 协议 / 会话状态都不动。选中后保持到手动切回（一个模式，
// 不是一次性选项）：接着补一句「继续」时规范也跟着走。

import { Check, ChevronDown, ListChecks } from 'lucide-react';

import {
    Button,
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuTrigger,
} from '@diy-agent/ui-shadcn';

import type { WorkMode } from '../workModes';
import { WORK_MODES } from '../workModes';

export function WorkModeChip({
    value,
    onChange,
}: {
    value: WorkMode;
    onChange: (mode: WorkMode) => void;
}) {
    return (
        <DropdownMenu>
            <DropdownMenuTrigger
                render={
                    <Button
                        variant="outline"
                        size="xs"
                        aria-label={`工作方式：${value.label}`}
                        className="shrink-0 text-muted-foreground"
                    />
                }
            >
                <ListChecks className="size-3 shrink-0" />
                <span className="max-w-40 truncate">{value.label}</span>
                <ChevronDown className="size-3 shrink-0" />
            </DropdownMenuTrigger>
            <DropdownMenuContent side="top" align="start" className="w-72">
                {WORK_MODES.map((mode) => (
                    <DropdownMenuItem key={mode.id} onClick={() => onChange(mode)}>
                        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                            <span className="text-xs text-foreground">{mode.label}</span>
                            <span className="text-xs text-muted-foreground">{mode.summary}</span>
                        </span>
                        {mode.id === value.id && <Check className="size-3 shrink-0 text-foreground" />}
                    </DropdownMenuItem>
                ))}
            </DropdownMenuContent>
        </DropdownMenu>
    );
}
