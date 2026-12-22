// composer.tsx —— shadcn 皮肤的输入区：用 entity-chat 原 ComposerEditor（Lexical 富文本 + skill chip）
// + slash 补全（原 slashTriggerOf 规则），只换外层外观（发送/停止/禁用/extras）。
//
// 共享聊天面（ChatViewSurface / ChatViewComposer）与 entity-chat 的 composer 都复用同一份 ComposerEditor。

import { Paperclip, Plus, Send, Square } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';

import type { AgentAttachmentRef, AgentSkillInfo } from '@diy-agent/agent-protocol';
import {
    completeMention,
    filterMentionCandidates,
    isSubmitKey,
    mentionNamesOf,
    mentionQuery,
    moveActive,
    useComposer,
    type AgentMentionCandidate,
} from '@diy-agent/agent-ui';
import { InputGroup, InputGroupAddon, InputGroupButton, cn } from '@diy-agent/ui-shadcn';

import { AttachmentsRow, useComposerAttachments, type AttachmentUploader } from './attachments';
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
    const tokens = trigger.query
        .toLowerCase()
        .split(/\s+/)
        .filter((part) => part !== '');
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
    /** 发送；有附件时带 refs（空正文 + 有附件也合法） */
    onSend(text: string, attachments?: readonly AgentAttachmentRef[]): unknown;
    onStop?(): unknown;
    running?: boolean;
    disabled?: boolean;
    placeholder?: string;
    /** 输入框下方的额外内容：模型 chip、上下文信息… */
    extras?: ReactNode;
    /** 输入框上方的块（运行状态行 / 工作流参数卡） */
    above?: ReactNode;
    /** 可用技能（输入 `/` 或 `/skill:` 弹出补全） */
    skills?: readonly AgentSkillInfo[];
    /** 可 @ 的候选（输入 `@` 弹出补全菜单；不传 = 不启用） */
    mentions?: readonly AgentMentionCandidate[];
    /** 当前输入里 @ 了谁（名字，出现顺序去重）：底栏指示器等用 */
    onMentionsChange?: (names: readonly string[]) => void;
    /** 附件上传口：不传 = 后端不支持附件（入口禁用） */
    uploadAttachment?: AttachmentUploader;
    /** 换房间 / 换线程时清空待发附件 */
    attachmentsKey?: string;
    className?: string;
}

/** shadcn 皮肤版输入区：原 ComposerEditor（Lexical）+ slash 补全菜单 + 发送/停止 + extras */
export function AgentComposerShadcn(props: AgentComposerShadcnProps): ReactNode {
    const attachments = useComposerAttachments({
        ...(props.uploadAttachment === undefined ? {} : { putAttachment: props.uploadAttachment }),
        ...(props.attachmentsKey === undefined ? {} : { resetKey: props.attachmentsKey }),
    });
    const fileInputRef = useRef<HTMLInputElement | null>(null);
    const composer = useComposer({
        onSend: (text: string) => {
            const trimmed = text.trim();
            if (trimmed === '' && attachments.refs === undefined) return;
            const sent = props.onSend(trimmed, attachments.refs);
            void Promise.resolve(sent).then(
                () => attachments.clear(),
                () => undefined,
            );
        },
        running: props.running,
        disabled: props.disabled === true || attachments.busy === true,
        allowEmptySubmit: attachments.items.length > 0,
    });
    const handleRef = useRef<ComposerEditorHandle | null>(null);
    const [active, setActive] = useState(0);
    const [dismissed, setDismissed] = useState(false);
    const [plusOpen, setPlusOpen] = useState(false);
    const skillList = props.skills ?? [];
    const menu = dismissed ? undefined : slashCandidatesOf(composer.draft, props.skills ?? []);
    const items = menu?.items ?? [];
    const activeIndex = items.length === 0 ? 0 : Math.min(active, items.length - 1);
    // @ 补全：规则全在 agent-ui 的 mention.ts（与主 app 同一套），这里只做菜单 / 键盘
    const mentionList = useMemo(() => props.mentions ?? [], [props.mentions]);
    const mention = mentionQuery(composer.draft);
    const matches = useMemo(
        () => (mention === null ? [] : filterMentionCandidates(mentionList, mention)),
        [mentionList, mention],
    );
    const mentionOpen = mention !== null && !dismissed && mentionList.length > 0;
    const [mentionActive, setMentionActive] = useState(0);
    const mentionIndex = matches.length === 0 ? 0 : Math.min(mentionActive, matches.length - 1);

    useEffect(() => {
        setMentionActive(0);
    }, [mention]);

    useEffect(() => {
        props.onMentionsChange?.(mentionNamesOf(composer.draft, mentionList));
    }, [composer.draft, mentionList, props.onMentionsChange]);

    const pick = (candidate: SlashCandidate): void => {
        if (menu === undefined) return;
        handleRef.current?.insertSkill(candidate.name, menu.tokenLength);
        setDismissed(false);
        setActive(0);
    };

    const pickMention = (name: string): void => {
        composer.setDraft(completeMention(composer.draft, name));
        setDismissed(false);
        setMentionActive(0);
        requestAnimationFrame(() => handleRef.current?.focus());
    };

    // 返回 true = 这个键已吃掉（ComposerEditor 会交给 Lexical 吃掉命令，不再跑默认快捷键）
    const onKey = (event: KeyboardEvent): boolean => {
        // @ 菜单优先于 slash 菜单（浮层开着时，这几键不能落到发送上）
        if (mentionOpen) {
            if (event.key === 'Escape') {
                event.preventDefault();
                setDismissed(true);
                return true;
            }
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                if (matches.length === 0) return false;
                event.preventDefault();
                setMentionActive((current) => moveActive(current, event.key === 'ArrowDown' ? 1 : -1, matches.length));
                return true;
            }
            if ((event.key === 'Enter' || event.key === 'Tab') && !event.isComposing) {
                const picked = matches[mentionIndex];
                if (picked !== undefined) {
                    event.preventDefault();
                    pickMention(picked.name);
                    return true;
                }
            }
        }
        if (!mentionOpen && items.length > 0 && menu !== undefined) {
            if (event.key === 'ArrowDown') {
                event.preventDefault();
                setActive((activeIndex + 1) % items.length);
                return true;
            }
            if (event.key === 'ArrowUp') {
                event.preventDefault();
                setActive((activeIndex - 1 + items.length) % items.length);
                return true;
            }
            if (event.key === 'Escape') {
                event.preventDefault();
                setDismissed(true);
                return true;
            }
            if ((event.key === 'Enter' || event.key === 'Tab') && !event.isComposing) {
                event.preventDefault();
                pick(items[activeIndex] ?? items[0]!);
                return true;
            }
        }
        if (props.disabled !== true && props.running !== true) {
            if (isSubmitKey({ key: event.key, shiftKey: event.shiftKey, isComposing: event.isComposing })) {
                event.preventDefault();
                if (attachments.busy) {
                    attachments.warn('图还在上传，等缩略图出来再发（就一下）');
                    return true;
                }
                composer.submit();
                return true;
            }
        }
        return false;
    };

    return (
        <form
            className={cn('flex flex-col gap-2', props.className)}
            onSubmit={(event) => {
                event.preventDefault();
                composer.submit();
            }}
        >
            {props.above}
            <AttachmentsRow items={attachments.items} onRemove={attachments.remove} busy={attachments.busy} />
            {attachments.error !== undefined ? (
                <div className="text-xs text-destructive">{attachments.error}</div>
            ) : null}
            <div
                className="relative min-w-0 flex-1"
                onPaste={(event) => {
                    const transfer = event.clipboardData;
                    const fromItems = Array.from(transfer.items)
                        .filter((item) => item.kind === 'file')
                        .map((item) => item.getAsFile())
                        .filter((file): file is File => file !== null);
                    const files = fromItems.length > 0 ? fromItems : Array.from(transfer.files);
                    if (files.length > 0) {
                        event.preventDefault();
                        attachments.addFiles(files);
                        return;
                    }
                    if (transfer.types.includes('Files')) {
                        event.preventDefault();
                        attachments.warn('这条粘贴没带文件内容，拿不到图片字节 —— 把文件拖进来，或点回形针选');
                    }
                }}
                onDragOver={(event) => {
                    if (event.dataTransfer.types.includes('Files')) event.preventDefault();
                }}
                onDrop={(event) => {
                    const files = Array.from(event.dataTransfer.files);
                    if (files.length === 0) return;
                    event.preventDefault();
                    attachments.addFiles(files);
                }}
            >
                {mentionOpen ? (
                    <div
                        role="listbox"
                        aria-label="提及成员"
                        className="absolute inset-x-0 bottom-full z-10 mb-1 max-h-56 overflow-y-auto rounded-md border border-border bg-popover py-1 text-xs shadow-md"
                    >
                        {matches.length === 0 ? (
                            <div className="px-2.5 py-1.5 text-muted-foreground">没有匹配的成员</div>
                        ) : (
                            matches.map((candidate, index) => (
                                <button
                                    key={candidate.id}
                                    type="button"
                                    role="option"
                                    data-mention-index={index}
                                    aria-selected={index === mentionIndex}
                                    onMouseEnter={() => setMentionActive(index)}
                                    onMouseDown={(event) => {
                                        event.preventDefault();
                                        pickMention(candidate.name);
                                    }}
                                    className={cn(
                                        'flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-xs',
                                        index === mentionIndex ? 'bg-accent text-foreground' : 'hover:bg-muted/60',
                                    )}
                                >
                                    {candidate.color !== undefined ? (
                                        <span
                                            className="size-1.5 rounded-full"
                                            style={{ background: candidate.color }}
                                        />
                                    ) : null}
                                    <span className="truncate">{candidate.name}</span>
                                    {candidate.isOwner === true ? (
                                        <span className="ml-auto text-muted-foreground">owner</span>
                                    ) : null}
                                </button>
                            ))
                        )}
                    </div>
                ) : null}
                {!mentionOpen && items.length > 0 && menu !== undefined ? (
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
                {plusOpen && (skillList.length > 0 || attachments.supported) ? (
                    <div className="absolute bottom-full left-0 z-20 mb-1 max-h-56 w-full overflow-auto rounded-lg border border-border bg-popover p-1 text-xs shadow-md">
                        <button
                            type="button"
                            disabled={!attachments.supported}
                            title={attachments.supported ? '添加附件（图片 / 文件）' : '当前后端不支持附件'}
                            onMouseDown={(event) => {
                                event.preventDefault();
                                if (!attachments.supported) return;
                                fileInputRef.current?.click();
                                setPlusOpen(false);
                            }}
                            className="flex w-full items-center gap-2 rounded px-2 py-1 text-left hover:bg-muted/60 disabled:opacity-50"
                        >
                            <Paperclip className="size-3.5" />
                            添加附件{attachments.supported ? '' : '（不支持）'}
                        </button>
                        {skillList.map((skill) => (
                            <button
                                key={skill.name}
                                type="button"
                                onMouseDown={(event) => {
                                    event.preventDefault();
                                    handleRef.current?.insertSkill(skill.name, 0);
                                    setPlusOpen(false);
                                    handleRef.current?.focus();
                                }}
                                className="flex w-full flex-col items-start gap-0.5 rounded px-2 py-1 text-left hover:bg-muted/60"
                            >
                                <span className="font-mono">/skill:{skill.name}</span>
                                <span className="text-muted-foreground">{skill.desc}</span>
                            </button>
                        ))}
                    </div>
                ) : null}
                <InputGroup className="h-auto flex-col">
                    <div className="flex w-full items-center">
                        <input
                            ref={fileInputRef}
                            type="file"
                            multiple
                            className="hidden"
                            onChange={(event) => {
                                const files = Array.from(event.target.files ?? []);
                                if (files.length > 0) attachments.addFiles(files);
                                event.target.value = '';
                            }}
                        />
                        {skillList.length > 0 || attachments.supported ? (
                            <InputGroupAddon align="inline-start" className="shrink-0 gap-0.5 self-start pl-1.5 pt-1.5">
                                <InputGroupButton
                                    size="icon-sm"
                                    title="添加（附件 / 技能）"
                                    aria-expanded={plusOpen}
                                    onClick={() => setPlusOpen((value) => !value)}
                                >
                                    <Plus className="size-4" />
                                </InputGroupButton>
                            </InputGroupAddon>
                        ) : null}
                        <ComposerEditor
                            value={composer.draft}
                            onChange={(text) => {
                                setDismissed(false);
                                setActive(0);
                                setPlusOpen(false);
                                composer.setDraft(text);
                            }}
                            onKey={onKey}
                            placeholder={props.placeholder ?? '说点什么…'}
                            handleRef={handleRef}
                        />
                        <InputGroupAddon align="inline-end" className="shrink-0 gap-0.5 self-start pt-1.5 pr-1.5">
                            {props.running === true ? (
                                <InputGroupButton size="icon-sm" title="停止生成" onClick={() => void props.onStop?.()}>
                                    <Square className="size-4" />
                                </InputGroupButton>
                            ) : (
                                <InputGroupButton
                                    size="icon-sm"
                                    title="发送"
                                    disabled={
                                        props.disabled === true ||
                                        attachments.busy ||
                                        (composer.draft.trim() === '' && attachments.items.length === 0)
                                    }
                                    onClick={() => composer.submit()}
                                >
                                    <Send className="size-4" />
                                </InputGroupButton>
                            )}
                        </InputGroupAddon>
                    </div>
                    {props.extras !== undefined ? (
                        <InputGroupAddon align="block-end" className="gap-1 pr-1.5 pb-1">
                            <div className="agent-composer-extras flex w-full flex-wrap items-center gap-1">
                                {props.extras}
                            </div>
                        </InputGroupAddon>
                    ) : null}
                </InputGroup>
            </div>
        </form>
    );
}
