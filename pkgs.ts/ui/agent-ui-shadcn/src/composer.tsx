// composer.tsx —— shadcn 皮肤的输入区：用 entity-chat 原 ComposerEditor（Lexical 富文本 + skill chip）
// + slash 补全（原 slashTriggerOf 规则），只换外层外观（发送/停止/禁用/extras）。
//
// 迁移页与 demo 的 AgentChatShadcn 都用这一份；entity-chat 的 composer 也复用同一份 ComposerEditor。

import { useRef, useState, type ReactNode } from 'react';

import type { AgentSkillInfo } from '@diy-agent/agent-protocol';
import { isSubmitKey, useComposer } from '@diy-agent/agent-ui';
import { Button, cn } from '@diy-agent/ui-shadcn';

import { ComposerEditor, type ComposerEditorHandle } from './composer-editor';
import { slashTriggerOf } from './slash-trigger';

export { slashTriggerOf };

export interface SlashCandidate {
    name: string;
    desc: string;
    /** 选中后插入输入框的命令（由 ComposerEditor 插成 chip） */
    command: string;
}

export interface SlashMenuState {
    /** 正在敲的 `/…` 整段长度（选中后先删它） */
    tokenLength: number;
    query: string;
    items: readonly SlashCandidate[];
}

/** 由输入草稿 + 技能清单算出 slash 候选（纯函数，便于单测） */
export function slashCandidatesOf(draft: string, skills: readonly AgentSkillInfo[]): SlashMenuState | undefined {
    const trigger = slashTriggerOf(draft);
    if (trigger === null) return undefined;
    const tokens = trigger.query.toLowerCase().split(/\s+/).filter((part) => part !== '');
    const items: SlashCandidate[] = [];
    for (const skill of skills) {
        const haystack = `skill ${skill.name} ${skill.desc}`.toLowerCase();
        if (tokens.every((token) => haystack.includes(token))) {
            items.push({ name: skill.name, desc: skill.desc, command: `/skill:${skill.name} ` });
        }
    }
    return items.length === 0 ? undefined : { tokenLength: trigger.tokenLength, query: trigger.query, items };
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

/** shadcn 皮肤版输入区：原 ComposerEditor（Lexical）+ slash 补全菜单 + 发送/停止 + extras */
export function AgentComposerShadcn(props: AgentComposerShadcnProps): ReactNode {
    const composer = useComposer({ onSend: props.onSend, running: props.running, disabled: props.disabled });
    const handleRef = useRef<ComposerEditorHandle | null>(null);
    const [active, setActive] = useState(0);
    const [dismissed, setDismissed] = useState(false);
    const menu = dismissed ? undefined : slashCandidatesOf(composer.draft, props.skills ?? []);
    const items = menu?.items ?? [];
    const activeIndex = items.length === 0 ? 0 : Math.min(active, items.length - 1);

    const pick = (candidate: SlashCandidate): void => {
        if (menu === undefined) return;
        handleRef.current?.insertSkill(candidate.name, menu.tokenLength);
        setDismissed(false);
        setActive(0);
    };

    const onKey = (event: KeyboardEvent): void => {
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
            if ((event.key === 'Enter' || event.key === 'Tab') && !event.isComposing) {
                event.preventDefault();
                pick(items[activeIndex] ?? items[0]!);
                return;
            }
        }
        if (props.disabled !== true && props.running !== true) {
            if (isSubmitKey({ key: event.key, shiftKey: event.shiftKey, isComposing: event.isComposing })) {
                event.preventDefault();
                composer.submit();
            }
        }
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
                    <ComposerEditor
                        value={composer.draft}
                        onChange={(text) => {
                            setDismissed(false);
                            setActive(0);
                            composer.setDraft(text);
                        }}
                        onKey={onKey}
                        placeholder={props.placeholder ?? '说点什么…'}
                        handleRef={handleRef}
                        className="rounded-lg border border-border"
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
