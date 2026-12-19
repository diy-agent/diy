// WorkModeChip —— 输入框底栏的「工作方式」：普通对话 / 用技能当规范 / 自定义规范。
//
// 引擎只提供 step_next 机制；**规范来自外部**（skill 的 SKILL.md、或用户写的一段文本）。
// 它在输入框内、底栏第一位：只改**发出去的那条消息的文本**（见 workModes.ts），
// 后端 / 协议 / 会话状态都不动。

import { Check, ChevronDown, ListChecks } from 'lucide-react';

import {
    Button,
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuGroup,
    DropdownMenuItem,
    DropdownMenuLabel,
    DropdownMenuTrigger,
} from '@diy-agent/ui-shadcn';

import { workModeLabel, type WorkModeState } from './work-modes';
import type { ChatSkill } from './shared';

export function WorkModeChip({
    value,
    skills,
    onChange,
    onEditCustom,
}: {
    value: WorkModeState;
    /** 当前房间可用的技能（与 `/skill:` 补全同一份清单） */
    skills: readonly ChatSkill[];
    onChange: (next: WorkModeState) => void;
    /** 点「自定义规范…」：打开编辑框（保存后由宿主切到 custom） */
    onEditCustom: () => void;
}) {
    const label = workModeLabel(value);
    const isCurrent = (state: WorkModeState): boolean => {
        if (state.kind !== value.kind) return false;
        if (state.kind === 'skill' && value.kind === 'skill') return state.skill === value.skill;
        return true;
    };
    return (
        <DropdownMenu>
            <DropdownMenuTrigger
                render={
                    <Button
                        variant="outline"
                        size="xs"
                        aria-label={`工作方式：${label}`}
                        className="shrink-0 text-muted-foreground"
                    />
                }
            >
                <ListChecks className="size-3 shrink-0" />
                <span className="max-w-40 truncate">{label}</span>
                <ChevronDown className="size-3 shrink-0" />
            </DropdownMenuTrigger>
            <DropdownMenuContent side="top" align="start" className="w-80">
                <DropdownMenuItem onClick={() => onChange({ kind: 'normal' })}>
                    <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                        <span className="text-xs text-foreground">普通对话</span>
                        <span className="text-xs text-muted-foreground">照常对话，不附加任何规范</span>
                    </span>
                    {isCurrent({ kind: 'normal' }) && <Check className="size-3 shrink-0 text-foreground" />}
                </DropdownMenuItem>
                {skills.length > 0 && (
                    <DropdownMenuGroup>
                        <DropdownMenuLabel>用技能当工作规范（发送时注入 SKILL.md）</DropdownMenuLabel>
                        {skills.map((skill) => (
                            <DropdownMenuItem key={skill.name} onClick={() => onChange({ kind: 'skill', skill: skill.name })}>
                                <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                                    <span className="truncate text-xs text-foreground">/skill:{skill.name}</span>
                                    <span className="truncate text-xs text-muted-foreground">{skill.desc}</span>
                                </span>
                                {isCurrent({ kind: 'skill', skill: skill.name }) && (
                                    <Check className="size-3 shrink-0 text-foreground" />
                                )}
                            </DropdownMenuItem>
                        ))}
                    </DropdownMenuGroup>
                )}
                <DropdownMenuGroup>
                    <DropdownMenuLabel>自定义</DropdownMenuLabel>
                    <DropdownMenuItem onClick={onEditCustom}>
                        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                            <span className="text-xs text-foreground">
                                {value.kind === 'custom' ? '编辑自定义规范…' : '自定义规范…'}
                            </span>
                            <span className="text-xs text-muted-foreground">写一段文本，接在消息后面当工作规范</span>
                        </span>
                        {isCurrent({ kind: 'custom', text: '' }) && <Check className="size-3 shrink-0 text-foreground" />}
                    </DropdownMenuItem>
                </DropdownMenuGroup>
            </DropdownMenuContent>
        </DropdownMenu>
    );
}
