// composer.tsx —— shadcn 皮肤的输入区：复用 agent-ui 的 `useComposer` 行为（回车 / IME /
// 多行 / 发送停止 / 禁用 / extras），并支持 slash 命令补全（`/skill:<名>`）。
//
// 迁移页与 demo 的 AgentChatShadcn 都用这一份（不再各写一个 Composer）。

import { useRef, useState, type KeyboardEvent, type ReactNode } from 'react';

import type { AgentSkillInfo } from '@diy-agent/agent-protocol';
import { useComposer } from '@diy-agent/agent-ui';
import { Button, Textarea, cn } from '@diy-agent/ui-shadcn';

export interface SlashCandidate {
    name: string;
    desc: string;
    /** 选中后插入输入框的文本（`/skill:<名> `） */
    command: string;
}

export interface SlashMenuState {
    /** `/` 的位置（替换起点） */
    start: number;
    query: string;
    items: readonly SlashCandidate[];
}

/** 当前输入末尾是否在打 slash 命令（`/` 在行首或空白后） */
export function slashTriggerOf(text: string): { query: string; start: number } | undefined {
    const match = /(?:^|\s)\/([^\s]*)$/.exec(text);
    if (match === null) return undefined;
    const query = match[1] ?? '';
    return { query, start: text.length - query.length - 1 };
}

/** 由输入草稿 + 技能清单算出 slash 候选（纯函数，便于单测） */
export function slashCandidatesOf(draft: string, skills: readonly AgentSkillInfo[]): SlashMenuState | undefined {
    const trigger = slashTriggerOf(draft);
    if (trigger === undefined) return undefined;
    const query = trigger.query.toLowerCase();
    const items: SlashCandidate[] = [];
    for (const skill of skills) {
        const label = `skill:${skill.name}`.toLowerCase();
        if (
            query === '' ||
            label.includes(query) ||
            skill.name.toLowerCase().includes(query) ||
            skill.desc.toLowerCase().includes(query)
        ) {
            items.push({ name: skill.name, desc: skill.desc, command: `/skill:${skill.name} ` });
        }
    }
    return items.length === 0 ? undefined : { ...trigger, items };
}

export interface AgentComposerShadcnProps {
    onSend(text: string): unknown;
    onStop?(): unknown;
    running?: boolean;
    disabled?: boolean;
    placeholder?: string;
    /** 输入框下方的额外内容：模型 chip、上下文信息… */
    extras?: ReactNode;
    /** 可用技能（输入 `/` 或 `/skill:` 弹出补全） */
    skills?: readonly AgentSkillInfo[];
    className?: string;
}

/** shadcn 皮肤版输入区：多行 Textarea + slash 补全菜单 + 发送/停止 Button + extras 插槽 */
export function AgentComposerShadcn(props: AgentComposerShadcnProps): ReactNode {
    const composer = useComposer({ onSend: props.onSend, running: props.running, disabled: props.disabled });
    const textareaRef = useRef<HTMLTextAreaElement>(null);
    const [active, setActive] = useState(0);
    const [dismissed, setDismissed] = useState(false);
    const menu = dismissed ? undefined : slashCandidatesOf(composer.draft, props.skills ?? []);
    const items = menu?.items ?? [];
    const activeIndex = items.length === 0 ? 0 : Math.min(active, items.length - 1);

    const pick = (candidate: SlashCandidate): void => {
        if (menu === undefined) return;
        const next = `${composer.draft.slice(0, menu.start)}${candidate.command}`;
        composer.setDraft(next);
        setDismissed(false);
        setActive(0);
        requestAnimationFrame(() => textareaRef.current?.focus());
    };

    const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
        if (items.length > 0 && menu !== undefined) {
            if (event.key === 'ArrowDown') {
                event.preventDefault();
                setActive((activeIndex + 1) % items.length);
                return;
            }
            if (event.key === 'ArrowUp') {
                event.preventDefault();
                setActive((activeIndex - 1 + items.length) % items.length);
                return;
            }
            if (event.key === 'Escape') {
                event.preventDefault();
                setDismissed(true);
                return;
            }
            if ((event.key === 'Enter' || event.key === 'Tab') && !event.nativeEvent.isComposing) {
                event.preventDefault();
                pick(items[activeIndex] ?? items[0]!);
                return;
            }
        }
        composer.onKeyDown(event);
    };

    return (
        <form
            className={cn('flex flex-col gap-2', props.className)}
            onSubmit={(event) => {
                event.preventDefault();
                composer.submit();
            }}
        >
            <div className="flex items-end gap-2">
                <div className="relative min-w-0 flex-1">
                    {items.length > 0 && menu !== undefined ? (
                        <div
                            role="listbox"
                            aria-label="slash 命令"
                            className="absolute bottom-full left-0 z-10 mb-1 max-h-56 w-full overflow-auto rounded-lg border border-border bg-popover p-1 text-xs shadow-md"
                        >
                            {items.map((item, index) => (
                                <button
                                    key={item.name}
                                    type="button"
                                    role="option"
                                    aria-selected={index === activeIndex}
                                    onMouseDown={(event) => {
                                        event.preventDefault();
                                        pick(item);
                                    }}
                                    className={cn(
                                        'flex w-full flex-col items-start gap-0.5 rounded px-2 py-1 text-left',
                                        index === activeIndex ? 'bg-muted' : 'hover:bg-muted/60',
                                    )}
                                >
                                    <span className="font-mono">/skill:{item.name}</span>
                                    <span className="text-muted-foreground">{item.desc}</span>
                                </button>
                            ))}
                        </div>
                    ) : null}
                    <Textarea
                        ref={textareaRef}
                        value={composer.draft}
                        rows={2}
                        onChange={(event) => {
                            setDismissed(false);
                            setActive(0);
                            composer.setDraft(event.target.value);
                        }}
                        onKeyDown={onKeyDown}
                        onCompositionStart={composer.onCompositionStart}
                        onCompositionEnd={composer.onCompositionEnd}
                        placeholder={props.placeholder ?? '说点什么…'}
                        aria-label="消息"
                        disabled={props.disabled}
                        className="min-h-16 w-full"
                    />
                </div>
                <div className="flex shrink-0 items-center gap-1">
                    <Button
                        type="submit"
                        disabled={props.disabled === true || props.running === true || composer.draft.trim() === ''}
                    >
                        发送
                    </Button>
                    {props.running === true && props.onStop !== undefined ? (
                        <Button type="button" variant="outline" onClick={() => void props.onStop?.()}>
                            停止
                        </Button>
                    ) : null}
                </div>
            </div>
            {props.extras !== undefined ? (
                <div className="agent-composer-extras flex items-center gap-2">{props.extras}</div>
            ) : null}
        </form>
    );
}
