// SkillCitation —— 用户消息里的 `/skill:<名>` 内联技能块（u65），hover 弹信息卡（u68/u69）。
//
// 样式对齐输入框里的 skill 富文本块（`.cn-skill-chip`，mono 小圆角）：消息正文里的
// `/skill:<名>` 就地渲染成 inline 块；hover（/键盘聚焦）弹出信息卡：
//   · 顶部 bar：技能名 + 源码图标（切换信息 / 编辑器模式）+ 打开所在目录 + 最大化（大半屏）
//   · 信息模式：技能说明 + SKILL.md path + 正文（去 frontmatter）
//   · 编辑器模式：CodePane 看 SKILL.md 实际原文（含 frontmatter）
//   · 下边缘可拖拽调节高度（内联 style 动态尺寸，不走任意 Tailwind 值）
//
// 「打开所在目录」只 POST 给宿主 `/api/open-directory`（apps/diy2 宿主层用 os 判平台）；
// 这里不 import 任何 node / os 模块（UI 在浏览器里跑）。
//
// 数据来自服务端结构化字段 `item.data.skills`（name/desc/path/content/source）；
// 老消息没有 path/content/source 时卡片如实兜底，不假装有。

import * as React from 'react';

import { Code2, FolderOpen, Maximize2, Minimize2 } from 'lucide-react';

import {
    refTokensOf,
    type ChatMentionRef,
    type ChatRef,
    type ChatSkillRef,
    type RefToken,
} from '@diy-agent/protocol';
import {
    Button,
    InlineCitation,
    InlineCitationCard,
    InlineCitationCardBody,
    InlineCitationCardTrigger,
    InlineCitationQuote,
    InlineCitationSource,
} from '@diy-agent/ui-shadcn';

import { CodePane } from './CodePane';
import { RefChip } from './RefChip';

const CARD_MIN_HEIGHT = 160;
const CARD_DEFAULT_HEIGHT = 320;

/** 启动拖拽调高（下边缘）：按当前卡高起算，限制在 160px 与视口 90% 之间 */
function startResize(event: React.PointerEvent<HTMLDivElement>, onHeight: (height: number) => void): void {
    event.preventDefault();
    const startY = event.clientY;
    const card = event.currentTarget.closest<HTMLElement>('[data-slot="inline-citation-card-body"]');
    const startHeight = card?.getBoundingClientRect().height ?? CARD_DEFAULT_HEIGHT;
    const move = (ev: PointerEvent): void => {
        const next = Math.max(
            CARD_MIN_HEIGHT,
            Math.min(Math.round(window.innerHeight * 0.9), Math.round(startHeight + ev.clientY - startY)),
        );
        onHeight(next);
    };
    const stop = (): void => {
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', stop);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', stop);
}

/**
 * 技能卡片（消息历史与输入框 hover 共用**同一个组件**）：
 * bar（技能名 + 源码模式 + 打开目录 + 最大化）+ 信息 / 源码两模式 + 下缘拖高。
 */
export function SkillCard({
    skill,
    className,
}: {
    skill: ChatSkillRef;
    className?: string;
}): React.JSX.Element {
    const [mode, setMode] = React.useState<'info' | 'editor'>('info');
    const [maximized, setMaximized] = React.useState(false);
    const [height, setHeight] = React.useState<number | undefined>(undefined);
    const [openError, setOpenError] = React.useState<string | undefined>(undefined);
    const [opening, setOpening] = React.useState(false);

    const openDirectory = async (): Promise<void> => {
        if (skill.path === undefined) return;
        setOpenError(undefined);
        setOpening(true);
        try {
            const response = await fetch('/api/open-directory', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ path: skill.path }),
            });
            const body = (await response.json()) as { ok?: boolean; reason?: string };
            if (body.ok !== true) setOpenError(body.reason ?? '打开目录失败');
        } catch (cause) {
            setOpenError(cause instanceof Error ? cause.message : String(cause));
        }
        // 不用 finally：React Compiler 不支持 try/finally（跳过优化）
        setOpening(false);
    };

    const bodyStyle: React.CSSProperties = maximized
        ? { width: '90vw', maxWidth: '90vw', height: '75vh' }
        : { height: `${String(height ?? CARD_DEFAULT_HEIGHT)}px` };
    const widthClass = maximized ? '' : 'w-80 max-w-full';

    return (
        <div
            data-slot="skill-card"
            className={`flex flex-col overflow-hidden rounded-lg bg-popover text-popover-foreground shadow-md ring-1 ring-foreground/10 ${widthClass} ${className ?? ''}`}
            style={bodyStyle}
        >
            {/* 顶部 bar：技能名 + 源码模式 + 打开目录 + 最大化 */}
            <div className="flex shrink-0 items-center gap-1 border-b px-2 py-1">
                <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
                    技能 {skill.name}
                </span>
                <Button
                    variant="ghost"
                    size="icon-2xs"
                    title={mode === 'editor' ? '切回信息模式' : '源码 / 编辑器模式'}
                    aria-label={mode === 'editor' ? '切回信息模式' : '源码 / 编辑器模式'}
                    aria-pressed={mode === 'editor'}
                    onClick={() => setMode((value) => (value === 'editor' ? 'info' : 'editor'))}
                >
                    <Code2 />
                </Button>
                <Button
                    variant="ghost"
                    size="icon-2xs"
                    title={skill.path === undefined ? '没有 path，打不开目录' : '打开所在目录'}
                    aria-label="打开所在目录"
                    disabled={skill.path === undefined || opening}
                    onClick={() => void openDirectory()}
                >
                    <FolderOpen />
                </Button>
                <Button
                    variant="ghost"
                    size="icon-2xs"
                    title={maximized ? '还原' : '最大化（大半屏）'}
                    aria-label={maximized ? '还原' : '最大化'}
                    aria-pressed={maximized}
                    onClick={() => setMaximized((value) => !value)}
                >
                    {maximized ? <Minimize2 /> : <Maximize2 />}
                </Button>
            </div>
            {openError === undefined ? null : (
                <div className="shrink-0 px-2 py-1 text-xs text-destructive">{openError}</div>
            )}
            {mode === 'editor' ? (
                <div className="flex min-h-0 flex-1 flex-col p-1">
                    <CodePane
                        text={skill.source ?? skill.content ?? ''}
                        empty="（这条消息没有源码可看：旧消息或技能文件当时读不了）"
                        height="min-h-0 flex-1"
                    />
                </div>
            ) : (
                <div className="flex min-h-0 flex-1 flex-col overflow-auto">
                    <InlineCitationSource
                        title={`技能 ${skill.name}`}
                        description={skill.desc ?? '技能引用（悬停查看 SKILL.md 与正文）'}
                    />
                    {skill.path === undefined ? null : (
                        <div className="border-t px-3 py-2 font-mono text-xs break-all text-muted-foreground">
                            {skill.path}
                        </div>
                    )}
                    <InlineCitationQuote className="max-h-none overflow-visible whitespace-pre-wrap break-words font-mono text-foreground">
                        {skill.content ?? '（这条消息没有存正文：旧消息或技能文件当时读不了）'}
                    </InlineCitationQuote>
                </div>
            )}
            {/* 下边缘拖拽条：只能在这里调高，不挡正文滚动 */}
            <div
                title="拖动调节高度"
                className="h-1.5 shrink-0 cursor-row-resize touch-none bg-border/60 hover:bg-border"
                onPointerDown={(event) => {
                    setMaximized(false);
                    startResize(event, setHeight);
                }}
            />
        </div>
    );
}

/** 一条内联技能块：hover 弹出的信息卡（内容就是共用的 SkillCard） */
export function SkillInlineCitation({
    skill,
    label,
}: {
    skill: ChatSkillRef;
    label: React.ReactNode;
}): React.JSX.Element {
    return (
        <InlineCitation>
            <InlineCitationCard>
                <InlineCitationCardTrigger
                    className="mx-0.5 font-mono text-xs font-normal"
                    title={`技能 ${skill.name}`}
                >
                    {label}
                </InlineCitationCardTrigger>
                <InlineCitationCardBody className="w-auto max-w-none border-0 bg-transparent p-0 shadow-none ring-0">
                    <SkillCard skill={skill} />
                </InlineCitationCardBody>
            </InlineCitationCard>
        </InlineCitation>
    );
}

/** 从旧快照（mentions / skills）或统一 refs 里找这条 token 的数据（找不到 = 让卡片自己现查） */
function snapshotOfToken(
    token: RefToken,
    refs: readonly ChatRef[],
    mentions: readonly ChatMentionRef[],
    skills: readonly ChatSkillRef[],
): ChatRef | undefined {
    if (token.id !== undefined) {
        const found = refs.find((ref) => ref.type === token.type && ref.id === token.id);
        if (found !== undefined) return found;
    }
    if (token.number !== undefined) {
        const found = refs.find((ref) => ref.type === token.type && ref.number === token.number);
        if (found !== undefined) return found;
    }
    if (token.type === 'skill' && token.id !== undefined) {
        const skill = skills.find((item) => item.name === token.id);
        if (skill !== undefined) {
            return {
                type: 'skill',
                id: skill.name,
                label: token.label,
                ...(skill.desc === undefined ? {} : { desc: skill.desc }),
                ...(skill.path === undefined ? {} : { path: skill.path }),
                ...(skill.content === undefined ? {} : { content: skill.content }),
                ...(skill.source === undefined ? {} : { source: skill.source }),
            };
        }
    }
    if (token.type === 'task' || token.type === 'project') {
        const mention = mentions.find((item) =>
            token.id !== undefined
                ? item.id === token.id
                : token.number !== undefined && item.number === token.number,
        );
        if (mention !== undefined) {
            return {
                type: mention.kind,
                id: mention.id,
                label: token.label,
                ...(mention.number === undefined ? {} : { number: mention.number }),
                ...(mention.title === undefined ? {} : { title: mention.title }),
                ...(mention.status === undefined ? {} : { status: mention.status }),
            };
        }
    }
    return undefined;
}

/**
 * 用户消息正文：统一引用记号（`refTokensOf`：新 `ref:` 链接 + 旧 mention:/requirement: +
 * 旧裸文本 `#R3` / `#B2` / `@1` / `/skill:<名>` 等）→ 全部交给 `RefChip`（u94）。
 */
export function UserMessageText({
    text,
    skills,
    mentions,
    refs,
}: {
    text: string;
    skills?: readonly ChatSkillRef[];
    mentions?: readonly ChatMentionRef[];
    refs?: readonly ChatRef[];
}): React.JSX.Element {
    const tokens = refTokensOf(text);
    if (tokens.length === 0) return <>{text}</>;
    const refList = refs ?? [];
    const mentionList = mentions ?? [];
    const skillList = skills ?? [];
    const nodes: React.ReactNode[] = [];
    let last = 0;
    for (const token of tokens) {
        if (token.index < last) continue;
        const ref = snapshotOfToken(token, refList, mentionList, skillList);
        // 技能：没匹配到（不在 skills / refs 里）→ 保持原文（u65 口径：不假装认得出）
        if (token.type === 'skill' && ref === undefined) continue;
        if (token.index > last) nodes.push(text.slice(last, token.index));
        nodes.push(
            <RefChip
                key={`ref-${String(token.index)}`}
                type={token.type}
                {...(token.id === undefined ? {} : { id: token.id })}
                {...(token.number === undefined ? {} : { number: token.number })}
                label={token.label}
                {...(ref === undefined ? {} : { ref })}
            />,
        );
        last = token.index + token.text.length;
    }
    if (last < text.length) nodes.push(text.slice(last));
    return <>{nodes}</>;
}
