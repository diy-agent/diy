// composer.tsx —— 聊天输入区 + 技能/提及菜单（批 19 / u63-c：从 legacy Surface.tsx 原样提取）。
//
// Composer / PlusMenu / MentionMenu / SkillDetailCard / fuzzyMatch：代码与 legacy 一致；
// 数据与动作（draft / skills / mentionCandidates / attachments / noVision / send / cancel /
// reportMentions）由宿主经 props 注入 —— legacy ShadcnSurface 与共享面/demo 用同一份。

import * as React from 'react';

import { Paperclip, Plus, Send, Sparkles, Square } from 'lucide-react';

import type { AgentAttachmentRef } from '@diy-agent/agent-protocol';
import {
    completeMention,
    filterMentionCandidates,
    mentionLabelOf,
    mentionQuery,
    moveActive,
    refLabelOf,
    refLinkOf,
    refQuery,
    type MentionCandidate,
} from '@diy-agent/chat-core';
import {
    Button,
    InputGroup,
    InputGroupAddon,
    InputGroupButton,
} from '@diy-agent/ui-shadcn';

import { AttachmentsRow as SharedAttachmentsRow, type PendingAttachment } from '../attachments';
import { ComposerEditor, type ComposerEditorHandle } from '../composer-editor';
import type { ChatSkill } from './shared';
import { displayNameRanges, searchSkillHits, type MatchRange } from './fuzzy-match';
import { hoverCandidateOf } from './mention-hover';
import { PickerFilterBar, PickerSheet, type PickerKind } from './picker-sheet';
import {
    PICKER_SHEET_SPLIT_KEY,
    PICKER_SPLIT_DEFAULT,
    skillCommand,
    SLASH_SHEET_HEIGHT_KEY,
} from './slash-sheet';
import { slashTriggerOf } from '../slash-trigger';

/** 悬停卡片底部那行状态字（与 entity-chat 的词表对齐；共享包不引业务包，这里直写） */
const WORKITEM_STATUS_TEXT: Record<string, string> = { open: '未开始', done: '已完成', closed: '已验收' };
function hoverStatusTextOf(candidate: MentionCandidate): string {
    if (candidate.kind === 'project') return '项目';
    if (candidate.kind === 'global') return '全局';
    if (candidate.kind === 'workitem') return `WorkItem · ${WORKITEM_STATUS_TEXT[candidate.status ?? ''] ?? '未开始'}`;
    return candidate.status === 'closed' ? 'closed' : 'open';
}

/** u104：@ 候选的类别筛选（任务 / 项目 / 全局） */
const MENTION_FILTERS = [
    { value: 'all', label: '全部' },
    { value: 'task', label: '任务' },
    { value: 'project', label: '项目' },
    { value: 'global', label: '全局' },
] as const;
type MentionFilter = (typeof MENTION_FILTERS)[number]['value'];

/** u104 / #312 u4：# 候选的类别筛选（Work / WorkItem） */
const REF_FILTERS = [
    { value: 'all', label: '全部' },
    { value: 'task', label: 'Work' },
    { value: 'workitem', label: 'WorkItem' },
] as const;
type RefFilter = (typeof REF_FILTERS)[number]['value'];

/** 触发符：@ = 提及（mentionLabelOf）；# = 引用（refLabelOf：`#312` / `#312.1`） */
export type TriggerSigil = 'mention' | 'ref';

/** @ / # 选中项的右侧详情（u103：与 slash 同一个半屏分栏模式） */
function MentionDetailPane({
    candidate,
    sigil = 'mention',
}: {
    candidate: MentionCandidate | null;
    sigil?: TriggerSigil;
}): React.JSX.Element {
    if (candidate === null) {
        return (
            <div className="flex h-full min-h-0 flex-col gap-2" data-mention-detail>
                <div className="text-xs text-muted-foreground">没有匹配项</div>
                <div className="shrink-0 text-xs text-muted-foreground">Enter / Tab 插入 · ↑↓ 切换 · Esc 收起</div>
            </div>
        );
    }
    const label = sigil === 'ref' ? refLabelOf(candidate) : mentionLabelOf(candidate);
    const showTitle = candidate.kind === 'task' ? sigil === 'ref' || candidate.parent === undefined : true;
    return (
        <div className="flex h-full min-h-0 flex-col gap-2" data-mention-detail>
            <div className="flex shrink-0 items-baseline gap-2 whitespace-nowrap">
                <span className="font-mono text-sm text-foreground">{label}</span>
                <span className="ml-auto shrink-0 text-xs text-muted-foreground">
                    {hoverStatusTextOf(candidate)}
                </span>
            </div>
            {showTitle && candidate.title !== undefined && candidate.title !== '' && (
                <div className="shrink-0 break-words text-sm text-foreground">{candidate.title}</div>
            )}
            {candidate.kind === 'workitem' && candidate.workNumber !== undefined && (
                <div className="shrink-0 font-mono text-xs text-muted-foreground">
                    {`所属 Work #${String(candidate.workNumber)}${candidate.workTitle === undefined || candidate.workTitle === '' ? '' : ` ${candidate.workTitle}`}`}
                </div>
            )}
            {candidate.kind === 'workitem' && candidate.workNumber === undefined && candidate.parent !== undefined && candidate.parent !== '' && (
                <div className="shrink-0 font-mono text-xs text-muted-foreground">
                    {`所在批 #B${candidate.parent}`}
                </div>
            )}
            {candidate.kind === 'task' && candidate.parent !== undefined && candidate.parent !== '' && (
                <div className="shrink-0 font-mono text-xs text-muted-foreground">
                    {`所属项目 ${candidate.parent}`}
                </div>
            )}
            {candidate.kind === 'project' && candidate.dir !== undefined && (
                <div className="shrink-0 break-all font-mono text-xs text-muted-foreground">
                    {`目录 ${candidate.dir}`}
                </div>
            )}
            <div className="min-h-0 flex-1" />
            <div className="shrink-0 text-xs text-muted-foreground">Enter / Tab 插入 · ↑↓ 切换 · Esc 收起</div>
        </div>
    );
}

function escapeHtml(text: string): string {
    return text.replace(/[&<>\u0022\u0027]/g, (ch) => {
        const entity: Record<string, string> = {
            '&': '&amp;',
            '<': '&lt;',
            '>': '&gt;',
            '"': '&quot;',
            "'": '&#39;',
        };
        return entity[ch] ?? ch;
    });
}

/**
 * 搜索词高亮（u87）：把命中区间渲染成 <mark>。
 * ranges 是闭区间、已排序合并（fuzzy-match.ts 保证；u87）。
 *
 * 2027-01-01（Work #312 u6）：内容改走**非受管**的 `dangerouslySetInnerHTML`。
 * 原因：豆包扩展的 `doubao-vocabulary-highlight` 会把列表里的英文文本节点包进自己的
 * 自定义元素；而原来这里是 React 管理的 `<mark>` + 文本片段，查询一变（敲第一个字符）
 * 就重新切分字符 > 需要 `removeChild/insertBefore` 被搬走的文本节点 → react-dom 抛
 * `NotFoundError` → 根错误边界弹「界面报错了」提示（`@` 菜单没有这个高亮组件，所以不触发）。
 * 改成整段 innerHTML 写入后，React 只更新这一个 span 的属性，不再逐节点对账树。
 */
export function HighlightedText({
    text,
    ranges,
}: {
    text: string;
    ranges: readonly MatchRange[];
}): React.JSX.Element {
    let html = escapeHtml(text);
    if (ranges.length > 0 && text !== '') {
        html = '';
        let cursor = 0;
        for (const [start, end] of ranges) {
            const from = Math.max(cursor, Math.min(start, text.length));
            const to = Math.min(end, text.length - 1);
            if (to < from) continue;
            if (from > cursor) html += escapeHtml(text.slice(cursor, from));
            html += `<mark class="rounded-sm bg-primary/30 text-foreground">${escapeHtml(text.slice(from, to + 1))}</mark>`;
            cursor = to + 1;
        }
        if (cursor < text.length) html += escapeHtml(text.slice(cursor));
    }
    return <span className="contents" dangerouslySetInnerHTML={{ __html: html }} />;
}

/**
 * 技能详情卡（主从结构里的「详情」）。
 *
 * 2026-12-12 用户：「每个选择能否在 list 顶部再显示一个详细信息卡片，包括其所在目录
 * 完整描述等信息？list + detail 主从结构」
 *
 * 为什么单拎一个组件：`+` 技能屏与 `/skill` 下拉都要用它 —— 两份写法迟早会飘。
 * 卡片里描述**可以折行**（列表行不折行，那是为了不把每行撑成两行）。
 */
export function SkillDetailCard({ skill }: { skill: ChatSkill }): React.JSX.Element {
    return (
        /*
         * `h-[7.5rem]` **固定高**（2026-12-12 用户：「detail 高度固定，现在乱跳」）——
         * 描述长短差得很远（有的 20 字、有的 300 字），不固定的话换一行整个弹层就蹦一下。
         * 描述区 `flex-1 overflow-y-auto`：内容长了在**卡片内部**滚，不撑高卡片。
         *
         * `bg-muted`（不带 /NN）= **不透明**：半透明的底叠在弹层上会映出身后的聊天内容，
         * 长描述读不清（同日另一条）。
         */
        <div className="mt-1 flex h-30 flex-col rounded-md border bg-muted p-2">
            <div className="flex shrink-0 items-baseline gap-2 whitespace-nowrap">
                <span className="truncate font-mono text-xs text-foreground">{skill.name}</span>
                <span className="ml-auto shrink-0 text-xs text-muted-foreground">{skill.source}</span>
            </div>
            <p className="mt-1 min-h-0 flex-1 overflow-y-auto whitespace-pre-wrap break-words text-xs leading-relaxed text-muted-foreground">
                {skill.desc !== '' ? skill.desc : '（这个技能没有写描述）'}
            </p>
            <div className="mt-1 shrink-0 truncate font-mono text-xs text-muted-foreground" title={skill.path}>
                {skill.path}
            </div>
        </div>
    );
}

/**
 * slash 半屏弹层右侧的详情区（u84）：命令 / 来源 / 路径 / 完整描述。
 *
 * 与 SkillDetailCard 分开：那张是 `+` 菜单里跟列表挤在一起的小卡（固定高 h-30）；
 * 这张占满右栏（半屏高），描述区可以滚完整个 desc。
 */
export function SkillDetailPane({
    skill,
    nameRanges = [],
    descRanges = [],
}: {
    skill: ChatSkill;
    /** u89：搜索词命中区间（u87 的 searchSkillHits 给的）—— 右侧详情页也高亮 */
    nameRanges?: readonly MatchRange[];
    descRanges?: readonly MatchRange[];
}): React.JSX.Element {
    return (
        <div className="flex h-full min-h-0 flex-col gap-2" data-skill-detail>
            <div className="flex shrink-0 items-baseline gap-2 whitespace-nowrap">
                <span className="font-mono text-sm text-foreground">
                    /skill:
                    <HighlightedText text={skill.name} ranges={nameRanges} />
                </span>
                {skill.source !== undefined && skill.source !== '' && (
                    <span className="ml-auto shrink-0 text-xs text-muted-foreground">{skill.source}</span>
                )}
            </div>
            {skill.path !== undefined && skill.path !== '' && (
                <div className="shrink-0 break-all font-mono text-xs text-muted-foreground">{skill.path}</div>
            )}
            <p className="min-h-0 flex-1 overflow-y-auto whitespace-pre-wrap break-words text-sm leading-relaxed text-foreground">
                {skill.desc !== '' ? (
                    <HighlightedText text={skill.desc} ranges={descRanges} />
                ) : (
                    '（这个技能没有写描述）'
                )}
            </p>
            <div className="shrink-0 text-xs text-muted-foreground">Enter / Tab 插入 · ↑↓ 切换 · Esc 收起</div>
        </div>
    );
}

export function MentionMenu({
    candidates,
    activeIndex,
    onPick,
    onHover,
    sigil = 'mention',
}: {
    candidates: readonly MentionCandidate[];
    activeIndex: number;
    onPick: (candidate: MentionCandidate) => void;
    onHover: (index: number) => void;
    /** 触发符：@ = 提及；# = 引用（显示 `#312` / `#312.1`） */
    sigil?: TriggerSigil;
}) {
    // 高亮跟着滚（与 / 命令那个列表同一个毛病：选到下面几行时不会自动滚）
    const listRef = React.useRef<HTMLUListElement | null>(null);
    React.useEffect(() => {
        listRef.current
            ?.querySelector<HTMLElement>(`[data-mention-index="${activeIndex}"]`)
            ?.scrollIntoView({ block: 'nearest' });
    }, [activeIndex]);
    if (candidates.length === 0) {
        return <div className="px-3 py-2 text-xs text-muted-foreground">没有匹配项</div>;
    }
    return (
        <ul ref={listRef} role="listbox" className="min-w-full">
            {candidates.map((candidate, index) => {
                // u85：前缀序号 / 签注名淡色（mono muted），描述普通色 —— 三个触发符面板统一这套读法。
                //   · task：`@23` 淡色 + `项目 - 标题` 普通色（没有项目时只给标题）；
                //   · workitem / batch：`#W5` / `#B31`（面包屑）淡色 + 标题普通色；
                //   · project / global / bot：本就是 名（淡色）+ 描述（普通色）。
                const label = sigil === 'ref' ? refLabelOf(candidate) : mentionLabelOf(candidate);
                const workPrefix =
                    sigil === 'ref'
                        ? label
                        : candidate.number === undefined
                          ? `@${candidate.name}`
                          : `@${candidate.number}`;
                const workTitle = candidate.title ?? '';
                const workDesc =
                    candidate.parent !== undefined && candidate.parent !== ''
                        ? workTitle === ''
                            ? candidate.parent
                            : `${candidate.parent} - ${workTitle}`
                        : workTitle;
                const showTitle = candidate.kind === 'task' ? workDesc !== '' : true;
                return (
                <li key={`${candidate.kind ?? 'bot'}:${candidate.id}`}>
                    <button
                        role="option"
                        data-mention-index={index}
                        aria-selected={index === activeIndex}
                        onMouseEnter={() => onHover(index)}
                        // mousedown 而不是 click：click 之前 textarea 会先失焦，光标位置就丢了
                        onMouseDown={(event) => {
                            event.preventDefault();
                            onPick(candidate);
                        }}
                        className={`flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-xs ${
                            index === activeIndex ? 'bg-accent text-foreground' : 'hover:bg-muted/60'
                        }`}
                    >
                        {candidate.kind === 'task' || candidate.kind === 'workitem' ? (
                            <>
                                <span className="shrink-0 font-mono text-muted-foreground">
                                    {candidate.kind === 'task' ? workPrefix : label}
                                </span>
                                {showTitle && (
                                    <span className="min-w-0 truncate">
                                        {candidate.kind === 'task' ? workDesc : (candidate.title ?? '')}
                                    </span>
                                )}
                                <span className="ml-auto shrink-0 text-xs text-muted-foreground">
                                    {candidate.kind === 'workitem'
                                        ? (WORKITEM_STATUS_TEXT[candidate.status ?? ''] ?? '')
                                        : candidate.status === 'closed'
                                          ? 'closed'
                                          : 'open'}
                                </span>
                            </>
                        ) : candidate.kind === 'project' || candidate.kind === 'global' ? (
                            <>
                                <span className="shrink-0 font-mono text-muted-foreground">@{candidate.name}</span>
                                {/* 同名项目（u97）：次列显示目录（靠它区分），没重名才显示名字 */}
                                <span className="min-w-0 truncate">
                                    {candidate.kind === 'project' && candidate.dir !== undefined
                                        ? candidate.dir
                                        : (candidate.title ?? candidate.name)}
                                </span>
                                <span className="ml-auto shrink-0 text-xs text-muted-foreground">
                                    {candidate.kind === 'global' ? '全局' : '项目'}
                                </span>
                            </>
                        ) : (
                            <>
                                {candidate.color !== undefined && (
                                    <span className="size-1.5 rounded-full" style={{ background: candidate.color }} />
                                )}
                                <span className="truncate">{candidate.name}</span>
                                {candidate.isOwner && (
                                    <span className="ml-auto text-xs text-muted-foreground">owner</span>
                                )}
                            </>
                        )}
                    </button>
                </li>
                );
            })}
        </ul>
    );
}

export interface ChatComposerAttachments {
    readonly items: readonly PendingAttachment[];
    readonly supported: boolean;
    readonly busy: boolean;
    readonly error: string | undefined;
    addFiles(files: readonly File[]): void;
    remove(ref: AgentAttachmentRef): void;
    clear(): void;
    refs: readonly AgentAttachmentRef[] | undefined;
    warn(message: string): void;
}

export interface ChatViewComposerProps {
    chatId: string;
    running?: boolean;
    /** u69：已关闭会话 —— 输入框 disable（不能再发送） */
    disabled?: boolean;
    disabledReason?: string;
    extras?: React.ReactNode;
    above?: React.ReactNode;
    /**
     * 输入框底栏第一位那颗「对话模式」chip（diy：Loop/普通 状态切换）。
     * 2026-12-19 用户裁：工作方式（skill/自定义规范）选项已清掉，loop 是房间状态不是指令；
     * 共享包不持有域状态，由宿主经这个槽位注入（缺省不显示）。
     */
    modeChip?: React.ReactNode;
    draft: {
        text: string;
        setText(text: string): void;
        status?: string;
        error?: string;
        clearIfMatches(text: string): void;
    };
    skills: readonly ChatSkill[];
    mentionCandidates: readonly MentionCandidate[];
    /**
     * `#` 引用候选（u95：任务 / WorkItem / 批）—— 选中后插入统一引用 chip `[显示](ref:<type>:<id>)`。
     * 不传 = 没有 `#` 补全（共享 demo 面）。
     */
    refCandidates?: readonly MentionCandidate[];
    attachments: ChatComposerAttachments;
    noVision?: boolean;
    placeholder: string;
    send(text: string, attachments?: readonly AgentAttachmentRef[]): Promise<void>;
    cancel(): void;
    /** 输入草稿变化时上报当前 @ 了谁（宿主接线到 diy composerMentions） */
    reportMentions?: (text: string) => void;
    /**
     * 任务提及 chip 的导航动作（`workId` = 任务 chat id）—— 偏移：host 用 store 导航。
     * 不传 = chip 不可点（共享演示面没有任务域）。
     */
    openWork?: (workId: string) => void;
    /**
     * 点击输入框里任意引用 chip 的导航：任务/项目/全局打开对应页面，WorkItem/批次定位账本条目。
     * 不传就退回只看 task/project 的 openWork。
     */
    navigateMention?: (candidate: MentionCandidate) => void;
    /**
     * 输入框 skill chip 的悬停卡片（u100）：宿主注入与消息历史同一个 SkillCard 组件；
     * 不传就不弹。
     */
    renderSkillCard?: (name: string) => React.ReactNode;
}

/** 输入区（批 19 / u63-c：从 legacy Surface 原样提取；域能力经 props 注入） */
export function ChatViewComposer(props: ChatViewComposerProps): React.ReactElement {
    const {
        running,
        disabled,
        disabledReason,
        extras,
        above,
        modeChip,
        draft,
        skills,
        mentionCandidates: candidates,
        refCandidates: refCandidateList,
        attachments,
        noVision,
        placeholder,
        send: sendMessage,
        cancel,
        reportMentions,
        openWork,
        navigateMention,
        renderSkillCard,
    } = props;
    const [submitting, setSubmitting] = React.useState(false);
    /**
     * 输入框的编程接口（ComposerEditor 暴露的 handle）：插入 chip / 纯文本、聚焦、取文本。
     *
     * 为什么不再是 `textareaRef`：`<textarea>` 只能整份换文本，而技能命令要变成**一个节点**（chip）。
     */
    const editorRef = React.useRef<ComposerEditorHandle | null>(null);
    React.useEffect(() => {
        reportMentions?.(draft.text);
    }, [draft.text, reportMentions]);
    const fileInputRef = React.useRef<HTMLInputElement | null>(null);
    /**
     * @ 补全的规则全在 chat-core（`mentionQuery` / `filterMentionCandidates` / `completeMention` /
     * `moveActive`）—— 那里是**单一真源**，因为两面必须给出同样的候选与同样的补全结果。
     * 这里只留两件 UI 自己的事：高亮第几个、以及「用户按过 Esc 就先别弹了」。
     */
    const query = mentionQuery(draft.text);
    const [mentionFilter, setMentionFilter] = React.useState<MentionFilter>('all');
    const matches = React.useMemo(() => {
        if (query === null) return [];
        const list = filterMentionCandidates(candidates, query);
        return mentionFilter === 'all' ? list : list.filter((candidate) => candidate.kind === mentionFilter);
    }, [candidates, query, mentionFilter]);
    /** 正在敲的 `@…` 整段长度（选中任务后 insertTask 要把它先删掉） */
    const mentionTokenLength = query === null ? 0 : query.length + 1;
    const [active, setActive] = React.useState(0);
    const [dismissed, setDismissed] = React.useState(false);
    const menuOpen = query !== null && !dismissed;

    // query 一变（继续打字 / 重打一个 @）高亮回到第一个；Esc 后重新打字重新弹
    React.useEffect(() => {
        setActive(0);
        setDismissed(false);
    }, [query]);
    React.useEffect(() => {
        setActive(0);
    }, [mentionFilter]);

    /**
     * `#` 引用补全（u95）：任务 / WorkItem / 批 —— 选中插入统一引用 chip（`[显示](ref:<type>:<id>)`）。
     * 规则同 `@`：`@` 正在弹时不让它抢；Esc 收起；查询变回空时自动重开。
     */
    const refCandidates = refCandidateList ?? [];
    const refTrigger = React.useMemo(
        () => (query === null ? refQuery(draft.text) : null),
        [query, draft.text],
    );
    const [refFilter, setRefFilter] = React.useState<RefFilter>('all');
    const refMatches = React.useMemo(() => {
        if (refTrigger === null) return [];
        const list = filterMentionCandidates(refCandidates, refTrigger);
        return refFilter === 'all' ? list : list.filter((candidate) => candidate.kind === refFilter);
    }, [refCandidates, refTrigger, refFilter]);
    const refTokenLength = refTrigger === null ? 0 : refTrigger.length + 1;
    const [refActive, setRefActive] = React.useState(0);
    const [refDismissed, setRefDismissed] = React.useState(false);
    const refMenuOpen = refTrigger !== null && !refDismissed;
    React.useEffect(() => {
        setRefActive(0);
        setRefDismissed(false);
    }, [refTrigger]);
    React.useEffect(() => {
        setRefActive(0);
    }, [refFilter]);

    /** 斜杠命令（2026-12-03）：输入 `/` 弹命令 —— 技能子命令 `/skill:<名>` 平铺成候选。
     *
     * 2026-12-17 起不限行首：前面已经写过文字（或已插过技能标签）后再敲 `/…` 也能触发；
     * 只取**末尾**那一段 `/...` 查询，前面的正文原样不动。规则在 `slashTrigger.ts`（有单测）。 */
    const slashTrigger = React.useMemo(() => slashTriggerOf(draft.text), [draft.text]);
    const slashQuery = slashTrigger?.query ?? null;
    const slashTokenLength = slashTrigger?.tokenLength ?? 0;
    const slashItems = React.useMemo(() => {
        if (slashQuery === null) return [];
        /*
         * 技能是**子命令**（`/skill:<名>`，2026-12-12 用户定，照 pi / dsh 的口径）。
         * `searchSkills` 是 Fuse.js 模糊搜索（按分数排序；名字 + 拼音 + 描述都进索引），
         * 用户记得的是「那个查日志的技能」、或拼音、或打错一个字母也能命中。
         */
        // `/loop:` 命令候选已随「loop 是状态不是指令」的实验移除（切模式走底栏 modeChip，由宿主注入）
        return searchSkillHits(skills, slashQuery).map((hit) => ({
            value: skillCommand(hit.skill.name),
            hint: hit.skill.desc,
            kind: 'skill' as const,
            // 挂着原行：选中项要在右侧详情区显示（名字 / 来源 / 完整 desc / 路径）
            skill: hit.skill,
            // u87 搜索词高亮：命中区间指向 name / desc 原文
            nameRanges: displayNameRanges(hit),
            descRanges: hit.descRanges,
        }));
    }, [slashQuery, skills]);
    const [slashActive, setSlashActive] = React.useState(0);
    const slashListRef = React.useRef<HTMLUListElement | null>(null);
    /**
     * slash 弹层（u86）：占满上半屏 —— 从视口顶到 50vh、横向铺满整个视口。
     * fixed 相对视口定位（不靠父级的 relative 上下文，那层只包住输入区、宽不是整屏）。
     */
    const slashOpen = !menuOpen && !refMenuOpen && !dismissed && slashQuery !== null && slashItems.length > 0;
    /**
     * 半屏选择器的高度（u88/u103）：null = 默认 50%（上半屏）；拖底边改成 px，
     * 所有选择器（slash / @ / # / + 技能屏）**共用这一份状态与同一个 localStorage key**。
     */
    const [sheetHeight, setSheetHeight] = React.useState<number | null>(() => {
        if (typeof localStorage === 'undefined') return null;
        try {
            const raw = localStorage.getItem(SLASH_SHEET_HEIGHT_KEY);
            const parsed = raw === null ? Number.NaN : Number(raw);
            return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
        } catch {
            return null;
        }
    });
    React.useEffect(() => {
        if (sheetHeight === null || typeof localStorage === 'undefined') return;
        try {
            localStorage.setItem(SLASH_SHEET_HEIGHT_KEY, String(sheetHeight));
        } catch {
            // 隐私模式写不了：高度只在本次会话有效
        }
    }, [sheetHeight]);
    /** 中线宽度（u105）：左列表宽 px；所有选择器共用一份记忆 */
    const [splitWidth, setSplitWidth] = React.useState<number>(() => {
        if (typeof localStorage === 'undefined') return PICKER_SPLIT_DEFAULT;
        try {
            const raw = localStorage.getItem(PICKER_SHEET_SPLIT_KEY);
            const parsed = raw === null ? Number.NaN : Number(raw);
            return Number.isFinite(parsed) && parsed > 0 ? parsed : PICKER_SPLIT_DEFAULT;
        } catch {
            return PICKER_SPLIT_DEFAULT;
        }
    });
    React.useEffect(() => {
        if (typeof localStorage === 'undefined') return;
        try {
            localStorage.setItem(PICKER_SHEET_SPLIT_KEY, String(splitWidth));
        } catch {
            // 同上：写不了就只在本次会话有效
        }
    }, [splitWidth]);
    const activePicker: PickerKind | null = slashOpen ? 'slash' : refMenuOpen ? 'ref' : menuOpen ? 'mention' : null;
    const activeMentionCandidate = matches[Math.min(active, Math.max(0, matches.length - 1))] ?? null;
    const activeRefCandidate = refMatches[Math.min(refActive, Math.max(0, refMatches.length - 1))] ?? null;
    /**
     * 高亮跟看滚动（2026-12-12 用户报：按下键到底时列表不自动滚，高亮那行跑出可视区）。
     *
     * `block: 'nearest'`：只滚到「刚好可见」，不会把整段对话一起带下去；
     * 它滚的是**最近的滚动容器**（就是那个 `max-h-56 overflow-auto` 的 ul）。
     */
    React.useEffect(() => {
        const list = slashListRef.current;
        if (list === null) return;
        list.querySelector<HTMLElement>(`[data-slash-index="${slashActive}"]`)?.scrollIntoView({ block: 'nearest' });
    }, [slashActive]);
    React.useEffect(() => {
        setSlashActive(0);
    }, [slashQuery]);
    /** 当前高亮那条（含命中区间）：右侧详情 + 搜索词高亮都用它 */
    const activeSlashItem = React.useMemo(() => {
        const picked = slashItems[Math.min(slashActive, Math.max(0, slashItems.length - 1))];
        return picked ?? null;
    }, [slashItems, slashActive]);
    /**
     * 把一串命令放进输入框。
     *
     * `2026-12-12 用户：/sdsd slash 命令需要选择后变成一个整体的标签` —— 所以技能命令走
     * `insertSkill`（Lexical 的 token 节点：退格一次整个没）。
     */
    const insertCommand = (text: string, options: { replace?: boolean } = {}): void => {
        const editor = editorRef.current;
        /*
         * `replace` = 这条命令是**从敲 `/…` 来的**：只抹掉末尾那串正在敲的查询，
         * 前面已经写好的正文 / 已插入的技能标签都保留（`+` 菜单进来时不清空）。
         */
        const skill = /^\/skill:([A-Za-z0-9_.-]+)\s*$/.exec(text);
        if (skill !== null) {
            if (editor !== null) {
                editor.insertSkill(skill[1]!, options.replace === true ? slashTokenLength : 0);
            } else draft.setText(text);
            return;
        }
        if (options.replace === true && editor !== null) editor.clear();
        if (editor !== null) editor.insertText(text, 0);
        else draft.setText(text);
    };

    const pickSlash = (value: string): void => {
        insertCommand(value, { replace: true });
    };

    const pick = (
        candidate: MentionCandidate,
        tokenLength: number = mentionTokenLength,
        sigil: TriggerSigil = 'mention',
    ) => {
        // 任务 / 项目 / WorkItem / 批候选 ⇒ 形成统一引用 chip（u95：`[显示](ref:<type>:<id>)`）
        if (
            (candidate.kind === 'task' ||
                candidate.kind === 'project' ||
                candidate.kind === 'global' ||
                candidate.kind === 'workitem') &&
            candidate.id !== ''
        ) {
            const editor = editorRef.current;
            const label = sigil === 'ref' ? refLabelOf(candidate) : mentionLabelOf(candidate);
            if (editor !== null) {
                editor.insertMention(candidate.kind, candidate.id, label, tokenLength);
            } else {
                const link = refLinkOf(candidate.kind, candidate.id, label);
                draft.setText(`${draft.text.slice(0, Math.max(0, draft.text.length - tokenLength))}${link} `);
            }
            setDismissed(false);
            setActive(0);
            setRefDismissed(false);
            setRefActive(0);
            requestAnimationFrame(() => editorRef.current?.focus());
            return;
        }
        const next = completeMention(draft.text, candidate.name);
        draft.setText(next);
        setDismissed(false);
        setActive(0);
        // 补全插在末尾，光标跟过去（Editor 的 value 同步会把光标放到末尾）
        requestAnimationFrame(() => editorRef.current?.focus());
    };

    /**
     * 任务 chip 的悬停卡片 + 点击导航（2026-12-20 用户）。
     *
     * chip 是 Lexical 自己 createDOM 出来的 span（带 `data-work-number`），不归 React 管；
     * 这里在外层做事件委托：mouseover 读属性 → 查候选表 → 用 `position: fixed` 画卡片。
     */
    const [workHover, setWorkHover] = React.useState<{
        candidate: MentionCandidate;
        /** 是否来自 `#` 引用候选（显示 refLabelOf：`#312` / `#312.1`） */
        fromRef: boolean;
        left: number;
        bottom: number;
    } | null>(null);
    /** 输入框 skill chip 悬停卡片（u100：与消息历史共用 SkillCard） */
    const [skillHover, setSkillHover] = React.useState<{
        name: string;
        left: number;
        bottom: number;
    } | null>(null);
    const hideTimer = React.useRef<number | null>(null);
    const cancelHide = React.useCallback(() => {
        if (hideTimer.current !== null) {
            window.clearTimeout(hideTimer.current);
            hideTimer.current = null;
        }
    }, []);
    const scheduleHide = React.useCallback(() => {
        cancelHide();
        hideTimer.current = window.setTimeout(() => {
            setWorkHover(null);
            setSkillHover(null);
        }, 220);
    }, [cancelHide]);
    React.useEffect(() => () => cancelHide(), [cancelHide]);

    const skillChipAt = (
        target: EventTarget | null,
    ): { name: string; element: HTMLElement } | undefined => {
        if (!(target instanceof Element)) return undefined;
        const element = target.closest<HTMLElement>('[data-skill-name]');
        if (element === null) return undefined;
        const name = element.dataset.skillName ?? '';
        return name === '' ? undefined : { name, element };
    };

    const taskChipAt = (
        target: EventTarget | null,
    ): { candidate: MentionCandidate; fromRef: boolean; element: HTMLElement } | undefined => {
        if (!(target instanceof Element)) return undefined;
        const element = target.closest<HTMLElement>('[data-mention-kind]');
        if (element === null) return undefined;
        // 2026-12-22 批 31 修改要求：批 / WorkItem chip 也要有悬停卡片（两套候选一起找）
        const candidate = hoverCandidateOf(
            candidates,
            refCandidates,
            element.dataset.mentionKind,
            element.dataset.mentionId,
        );
        if (candidate === undefined) return undefined;
        const fromRef = refCandidates.some((item) => item.id === candidate.id && item.kind === candidate.kind);
        return { candidate, fromRef, element };
    };

    const onComposerMouseOver = (event: React.MouseEvent): void => {
        if (renderSkillCard !== undefined) {
            const skill = skillChipAt(event.target);
            if (skill !== undefined) {
                cancelHide();
                const rect = skill.element.getBoundingClientRect();
                setSkillHover({
                    name: skill.name,
                    left: Math.min(Math.max(8, rect.left), Math.max(8, window.innerWidth - 340)),
                    bottom: window.innerHeight - rect.top + 6,
                });
                return;
            }
        }
        const found = taskChipAt(event.target);
        if (found === undefined) return;
        cancelHide();
        const rect = found.element.getBoundingClientRect();
        setWorkHover({
            candidate: found.candidate,
            fromRef: found.fromRef,
            left: Math.min(Math.max(8, rect.left), Math.max(8, window.innerWidth - 320)),
            bottom: window.innerHeight - rect.top + 6,
        });
    };
    const onComposerMouseOut = (event: React.MouseEvent): void => {
        if (taskChipAt(event.target) !== undefined) scheduleHide();
        else if (renderSkillCard !== undefined && skillChipAt(event.target) !== undefined) scheduleHide();
    };
    const onComposerClick = (event: React.MouseEvent): void => {
        const found = taskChipAt(event.target);
        if (found === undefined) return;
        if (navigateMention === undefined && openWork === undefined) return;
        event.preventDefault();
        cancelHide();
        setWorkHover(null);
        if (navigateMention !== undefined) navigateMention(found.candidate);
        else if (found.candidate.kind === 'task' || found.candidate.kind === 'project') {
            openWork?.(found.candidate.id);
        }
    };

    const send = () => {
        const text = draft.text.trim();
        if (submitting) return;
        // 图还在上传（refs 仍是 undefined）：这时候发出去 = **静默丢图**。
        // 用户实测报过「第一次发出去 bot 没收到图，重发才收到」—— 就是这一瞬间按了发送。
        // 不直接拦住不吭声，也不假装发成功：说清楚，让他等缩略图出来。
        if (attachments.busy) {
            attachments.warn('图还在上传，等缩略图出来再发（就一下）');
            return;
        }
        // 空正文 + 有附件是合法的（贴一张图什么都不打）
        if (text === '' && attachments.refs === undefined) return;
        setSubmitting(true);
        // 发送成功才清草稿与附件；失败两者都留着（用户能重发，不用重新贴一遍）
        void sendMessage(text, attachments.refs)
            .then(() => {
                draft.clearIfMatches(text);
                attachments.clear();
            })
            .catch(() => undefined)
            .finally(() => {
                setSubmitting(false);
                // 发完把焦点还给输入框。点发送键会让它变成 disabled，焦点掉到 <body>；
                // 之后按方向键/空格/PageDown 就不再滚消息区，而是滚整个页面 ——
                // 用户报的「发言后焦点跳到历史最上面」就是这一步丢的。
                editorRef.current?.focus();
            });
    };

    /**
     * 按键决策（菜单开合 / Enter 发送 / IME 保护）。
     *
     * 为什么从 JSX 里搬到这儿、并且改成**原生** KeyboardEvent：Lexical 的按键走它自己的
     * 命令系统（插件里注册 `KEY_DOWN_COMMAND`），拿到的是原生事件 —— 判定只留一处，
     * 才不会出现「原来的 textarea 里能用、换编辑器后失灵」。
     */
    // 返回 true = 这个键已吃掉：ComposerEditor 会把它交给 Lexical 吃掉命令（只 preventDefault
    // 不够 —— 默认快捷键还会跑，Enter 会被 PlainTextPlugin 插成换行，草稿对不上清不掉）。
    const handleKey = React.useCallback(
        (event: KeyboardEvent): boolean => {
            // IME 组合态：这里的回车 / Tab / 方向键都是输入法自己的，先让它上屏 / 选词
            if (event.isComposing) return false;
            // 斜杠菜单：上下选、Enter/Tab 确认、Esc 收起（不把前面已经写好的正文清掉）
            if (!menuOpen && !refMenuOpen && !dismissed && slashItems.length > 0) {
                if (event.key === 'Escape') {
                    event.preventDefault();
                    setDismissed(true);
                    return true;
                }
                if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                    event.preventDefault();
                    const delta = event.key === 'ArrowDown' ? 1 : -1;
                    setSlashActive((current) => {
                        const next = current + delta;
                        if (next < 0) return slashItems.length - 1;
                        if (next >= slashItems.length) return 0;
                        return next;
                    });
                    return true;
                }
                if (event.key === 'Enter' || event.key === 'Tab') {
                    const picked = slashItems[slashActive];
                    if (picked !== undefined) {
                        event.preventDefault();
                        pickSlash(picked.value);
                        return true;
                    }
                }
            }
            // `#` 引用候选（u95）：上下选、Enter/Tab 确认、Esc 关
            if (refMenuOpen) {
                if (event.key === 'Escape') {
                    event.preventDefault();
                    setRefDismissed(true);
                    return true;
                }
                if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                    event.preventDefault();
                    setRefActive((current) =>
                        moveActive(current, event.key === 'ArrowDown' ? 1 : -1, refMatches.length),
                    );
                    return true;
                }
                if (event.key === 'Enter' || event.key === 'Tab') {
                    const picked = refMatches[refActive];
                    // 空候选不吞键（下面 @ 同一口径）：没得选就让 Enter 落到发送，
                    // 否则按下去什么都不发生，看着就是「没效果」
                    if (picked !== undefined) {
                        event.preventDefault();
                        pick(picked, refTokenLength, 'ref');
                        return true;
                    }
                }
            }
            // 浮层开着时：上下选、Enter/Tab 确认、Esc 关。这几键不能落到「发送」上。
            if (menuOpen) {
                if (event.key === 'Escape') {
                    event.preventDefault();
                    setDismissed(true);
                    return true;
                }
                if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                    if (matches.length === 0) return false;
                    event.preventDefault();
                    setActive((current) => moveActive(current, event.key === 'ArrowDown' ? 1 : -1, matches.length));
                    return true;
                }
                if (event.key === 'Enter' || event.key === 'Tab') {
                    const picked = matches[active];
                    // 空候选不吞 Enter/Tab：没得选就放行（Enter 落到发送）
                    if (picked !== undefined) {
                        event.preventDefault();
                        pick(picked);
                        return true;
                    }
                }
            }
            // IME 组字中的 Enter 是上屏，不是发送（上面已经 return 过；这里再挡一次原生事件）
            if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
                event.preventDefault();
                send();
                return true;
            }
            return false;
        },
        [
            menuOpen,
            dismissed,
            slashItems,
            slashActive,
            matches,
            active,
            refMenuOpen,
            refMatches,
            refActive,
            refTokenLength,
            pickSlash,
            pick,
            send,
        ],
    );

    // u69：已关闭的会话 —— 整个输入区 disable，只留提示，不再接受输入
    if (disabled === true) {
        return (
            <div className="border-t bg-background px-4 py-3" data-composer-disabled>
                {above}
                <InputGroup className="pointer-events-none opacity-60">
                    <div className="flex w-full items-center px-2 py-2.5 text-sm text-muted-foreground">
                        {disabledReason ?? '该会话已关闭，不能发送消息'}
                    </div>
                </InputGroup>
            </div>
        );
    }

    return (
        <div className="border-t bg-background px-4 py-3">
            {draft.status === 'error' && (
                <div className="pb-1 text-xs text-destructive">
                    草稿未保存：{draft.error ?? '网络错误'}（重试中，内容还在）
                </div>
            )}
            {/*
             * 官方 prompt-input 的形状（2026-11-26 对齐 docs/ai-elements/base/prompt-input）：
             * 一个 InputGroup 就是整个输入区 —— 文本域 + 底栏（工具与发送都在框内）。
             * 之前是「手写圆角大框 + 里面再套一个 InputGroup + 外面再接一条 ComposerBar」，
             * 于是有两层边框，而工具条其实落在框外，看起来就还是个单行输入框。
             */}
            {above}
            {/* 待发附件与提示：放在输入框**上方** —— 与「刚贴进来」的动作最近 */}
            <SharedAttachmentsRow
                items={attachments.items}
                onRemove={(ref) => attachments.remove(ref)}
                busy={attachments.busy}
            />
            {noVision && (
                <div className="pb-1 text-xs text-destructive">
                    没有可用视觉模型：这张图不会被读取（设置 visionModel，或切到带 🖼 的模型）
                </div>
            )}
            {attachments.error !== undefined && (
                <div className="pb-1 text-xs text-destructive">{attachments.error}</div>
            )}
            <div
                className="relative"
                onMouseOver={onComposerMouseOver}
                onMouseOut={onComposerMouseOut}
                onClick={onComposerClick}
                /*
                 * 粘贴：只有**带文件**的那一种才拦（图片走附件上传，正文不进输入框）。
                 * 拦掉纯文字粘贴会让人没法往输入框里粘链接，所以二选一，不合并。
                 *
                 * 2026-12-12 换 Lexical 后它挂在外层：编辑器自己处理文本，我们只在
                 * 「有文件」时接手（那一秒编辑器什么都不会插）。
                 */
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
                    // 有「文件」类型却读不到内容（少数浏览器/终端只给文件引用不给字节）
                    if (transfer.types.includes('Files')) {
                        event.preventDefault();
                        attachments.warn('这条粘贴没带文件内容，拿不到图片字节 —— 把文件拖进来，或点回形针选');
                    }
                }}
                onDragOver={(event) => {
                    // 只有真的拖了文件才拦：否则「拖选文字」也会变成 drop 目标
                    if (event.dataTransfer.types.includes('Files')) event.preventDefault();
                }}
                onDrop={(event) => {
                    const files = Array.from(event.dataTransfer.files);
                    if (files.length === 0) return;
                    event.preventDefault();
                    attachments.addFiles(files);
                }}
            >
                {activePicker !== null && (
                    <PickerSheet
                        kind={activePicker}
                        label={activePicker === 'slash' ? 'slash 命令' : activePicker === 'ref' ? '引用' : '提及'}
                        height={sheetHeight}
                        onHeight={setSheetHeight}
                        splitWidth={splitWidth}
                        onSplitWidth={setSplitWidth}
                        filters={
                            activePicker === 'mention' ? (
                                <PickerFilterBar
                                    options={MENTION_FILTERS}
                                    value={mentionFilter}
                                    onChange={(next) => setMentionFilter(next as MentionFilter)}
                                />
                            ) : activePicker === 'ref' ? (
                                <PickerFilterBar
                                    options={REF_FILTERS}
                                    value={refFilter}
                                    onChange={(next) => setRefFilter(next as RefFilter)}
                                />
                            ) : undefined
                        }
                        list={
                            activePicker === 'slash' ? (
                                <ul ref={slashListRef} role="listbox" className="min-w-full">
                                    {slashItems.map((item, index) => (
                                        <li key={item.value} className="w-max min-w-full">
                                            <button
                                                role="option"
                                                data-slash-index={index}
                                                aria-selected={index === slashActive}
                                                title={item.hint}
                                                onMouseEnter={() => setSlashActive(index)}
                                                onMouseDown={(event) => {
                                                    event.preventDefault();
                                                    pickSlash(item.value);
                                                }}
                                                className={`flex w-full items-baseline gap-2 whitespace-nowrap px-3 py-1.5 text-left text-xs ${
                                                    index === slashActive
                                                        ? 'bg-accent text-foreground'
                                                        : 'hover:bg-muted/60'
                                                }`}
                                            >
                                                <span className="shrink-0 font-mono text-muted-foreground">
                                                    /skill:
                                                    <HighlightedText
                                                        text={item.skill.name}
                                                        ranges={item.nameRanges}
                                                    />
                                                </span>
                                                <span className="shrink-0 text-foreground">
                                                    <HighlightedText
                                                        text={item.hint}
                                                        ranges={item.descRanges}
                                                    />
                                                </span>
                                            </button>
                                        </li>
                                    ))}
                                </ul>
                            ) : activePicker === 'mention' ? (
                                <MentionMenu
                                    candidates={matches}
                                    activeIndex={active}
                                    onPick={(candidate) => pick(candidate)}
                                    onHover={setActive}
                                />
                            ) : (
                                <MentionMenu
                                    candidates={refMatches}
                                    activeIndex={refActive}
                                    onPick={(candidate) => pick(candidate, refTokenLength, 'ref')}
                                    onHover={setRefActive}
                                    sigil="ref"
                                />
                            )
                        }
                        onClose={() => {
                            if (activePicker === 'ref') setRefDismissed(true);
                            else setDismissed(true);
                        }}
                        detail={
                            activePicker === 'slash' ? (
                                activeSlashItem !== null ? (
                                    <SkillDetailPane
                                        skill={activeSlashItem.skill}
                                        nameRanges={activeSlashItem.nameRanges}
                                        descRanges={activeSlashItem.descRanges}
                                    />
                                ) : (
                                    <div className="text-xs text-muted-foreground">没有匹配的技能</div>
                                )
                            ) : (
                                <MentionDetailPane
                                    candidate={activePicker === 'mention' ? activeMentionCandidate : activeRefCandidate}
                                    sigil={activePicker === 'ref' ? 'ref' : 'mention'}
                                />
                            )
                        }
                    />
                )}
                {skillHover !== null && renderSkillCard !== undefined && (
                    <div
                        data-skill-hover-card
                        className="fixed z-50"
                        style={{ left: skillHover.left, bottom: skillHover.bottom }}
                        onMouseEnter={cancelHide}
                        onMouseLeave={scheduleHide}
                        onMouseDown={(event) => event.preventDefault()}
                    >
                        {renderSkillCard(skillHover.name)}
                    </div>
                )}
                {workHover !== null && (
                    <div
                        role="tooltip"
                        data-work-hover-card
                        className="fixed z-50 w-72 rounded-md border border-border bg-popover p-3 text-xs shadow-md"
                        style={{ left: workHover.left, bottom: workHover.bottom }}
                        onMouseEnter={cancelHide}
                        onMouseLeave={scheduleHide}
                        onMouseDown={(event) => event.preventDefault()}
                    >
                        <div className="flex items-baseline gap-2">
                            <span className="shrink-0 font-mono text-muted-foreground">
                                {workHover.fromRef
                                    ? refLabelOf(workHover.candidate)
                                    : mentionLabelOf(workHover.candidate)}
                            </span>
                            {workHover.candidate.kind !== 'task' && (
                                <span className="min-w-0 flex-1 truncate font-medium text-foreground">
                                    {workHover.candidate.title ?? workHover.candidate.name}
                                </span>
                            )}
                        </div>
                        <div className="mt-1.5 flex items-center gap-2 text-muted-foreground">
                            <span>{hoverStatusTextOf(workHover.candidate)}</span>
                            {navigateMention !== undefined ||
                            (openWork !== undefined &&
                                (workHover.candidate.kind === 'task' || workHover.candidate.kind === 'project')) ? (
                                <Button
                                    variant="ghost"
                                    size="xs"
                                    className="ml-auto"
                                    onClick={() => {
                                        if (navigateMention !== undefined) navigateMention(workHover.candidate);
                                        else openWork?.(workHover.candidate.id);
                                    }}
                                >
                                    {workHover.fromRef
                                        ? '打开 Work'
                                        : workHover.candidate.kind === 'project'
                                          ? '打开项目'
                                          : workHover.candidate.kind === 'global'
                                            ? '打开全局'
                                            : workHover.candidate.kind === 'workitem'
                                              ? '定位WorkItem'
                                              : '打开任务'}
                                </Button>
                            ) : null}
                        </div>
                    </div>
                )}
                {/* 结构：第一行 = 文本域 + 右侧「+ / 发送」；第二行 = 底栏 chips。
                    外层显式 `flex-col`：`cn-input-group` 的 `has-[>block-end]:flex-col` 只认
                    **直接子元素**，而这里 block-end 被包在第二行里 —— 不显式给就会退成 row。 */}
                <InputGroup className="h-auto flex-col">
                    <div className="flex w-full items-center">
                        {/* 「+」在**左边**（2026-12-12 用户：「把 + 按钮放到输入框左侧」）。
                            用 shadcn 的 `inline-start`（`order-first`），与发送那颗分居两端。 */}
                        <InputGroupAddon align="inline-start" className="shrink-0 gap-0.5 self-start pl-1.5 pt-1.5">
                            <PlusMenu
                                skills={skills}
                                {...(modeChip === undefined ? {} : { modeChip })}
                                attachDisabled={!attachments.supported || submitting}
                                onAttach={() => fileInputRef.current?.click()}
                                onInsert={insertCommand}
                                sheetHeight={sheetHeight}
                                onSheetHeight={setSheetHeight}
                                splitWidth={splitWidth}
                                onSplitWidth={setSplitWidth}
                                externalOpen={activePicker !== null}
                                onOpen={() => {
                                    setDismissed(true);
                                    setRefDismissed(true);
                                }}
                            />
                        </InputGroupAddon>
                        <ComposerEditor
                            value={draft.text}
                            onChange={(text) => {
                                draft.setText(text);
                                setDismissed(false);
                            }}
                            onKey={handleKey}
                            placeholder={placeholder}
                            handleRef={editorRef}
                        />
                        {/* 发送 / 停止：「放进文本框里」（用户 2026-12-09，shadcn 的 inline-end 模式）。
                        「+」已经挪到左边（见上方 inline-start）。 */}

                        <InputGroupAddon align="inline-end" className="shrink-0 gap-0.5 self-start pt-1.5 pr-1.5">
                            {/* 选图 / 选文件：粘贴与拖拽之外的第三条入口 ——
                            它也是唯一能被自动化测到的入口（拖拽要构造 DataTransfer） */}
                            <input
                                ref={fileInputRef}
                                type="file"
                                multiple
                                className="hidden"
                                onChange={(event) => {
                                    const files = Array.from(event.target.files ?? []);
                                    if (files.length > 0) attachments.addFiles(files);
                                    // 清空 value：同一个文件连选两次也要能再触发一次 change
                                    event.target.value = '';
                                }}
                            />
                            {running ? (
                                <InputGroupButton size="icon-sm" title="停止生成" onClick={() => cancel()}>
                                    <Square className="size-4" />
                                </InputGroupButton>
                            ) : (
                                <InputGroupButton
                                    size="icon-sm"
                                    title="发送"
                                    disabled={
                                        (draft.text.trim() === '' && attachments.refs === undefined) || submitting
                                    }
                                    onClick={send}
                                >
                                    <Send className="size-4" />
                                </InputGroupButton>
                            )}
                        </InputGroupAddon>
                    </div>
                    {/* 第二行：底栏 chips（上下文 / 模型 / 费用 / 作业）。
                        「+」与发送不占这一行（用户 2026-12-09）—— 它们在文本域右侧。 */}
                    <InputGroupAddon align="block-end" className="gap-1 pr-1.5 pb-1">
                        <div className="flex w-full flex-wrap items-center gap-1">{extras}</div>
                    </InputGroupAddon>
                </InputGroup>
            </div>
        </div>
    );
}

/**
 * 输入区左边那颗 **+**：附件与工作流的二级菜单（2026-12-03）。
 *
 * 为什么合成一个：两个独立按钮把输入区挤满，而它们都是「往这次对话里加东西」——
 * 一个入口、点开再分，是这一排该有的密度。
 */
export function PlusMenu({
    onAttach,
    attachDisabled,
    onInsert,
    skills,
    modeChip,
    sheetHeight,
    onSheetHeight,
    splitWidth,
    onSplitWidth,
    externalOpen,
    onOpen,
}: {
    onAttach: () => void;
    attachDisabled: boolean;
    onInsert: (text: string) => void;
    /** 当前房间能用的技能（`+` 菜单是发现路径，斜杠是熟练后的快路） */
    skills: readonly ChatSkill[];
    /** u65：对话模式 chip（原底栏那枚「普通对话」）收进 `+` 菜单里 */
    modeChip?: React.ReactNode;
    /** u103：与 slash/@/# 共用的半屏弹层高度 / 中线宽度 */
    sheetHeight: number | null;
    onSheetHeight: (next: number) => void;
    splitWidth: number;
    onSplitWidth: (next: number) => void;
    /** 别的选择器（@/#/slash）开着时关掉 + 技能弹层（同一个时刻只开一个） */
    externalOpen: boolean;
    onOpen: () => void;
}): React.JSX.Element {
    const [open, setOpen] = React.useState(false);
    const [stage, setStage] = React.useState<'main' | 'skills'>('main');
    /** 技能那一屏的过滤词（技能动辄几十个，不给人一个输入框就只能滚） */
    const [skillQuery, setSkillQuery] = React.useState('');
    // 搜索结果带命中区间（u87：过滤框的查询词在名字 / 描述里高亮）
    const skillHits = React.useMemo(
        () => searchSkillHits(skills, skillQuery),
        [skills, skillQuery],
    );
    /*
     * 主从（2026-12-12 用户）：「每个选择能否在 list 顶部再显示一个详细信息卡片，
     * 包括其所在目录完整描述等信息？list + detail 主从结构」
     *
     * `hovered` 由鼠标悬停给；没有悬停时就用过滤后的第一条 —— 卡片永远有东西可看。
     */
    const [hovered, setHovered] = React.useState<ChatSkill | null>(null);
    const detail = hovered ?? skillHits[0]?.skill ?? null;
    const detailHit = detail === null ? undefined : skillHits.find((hit) => hit.skill.name === detail.name);
    React.useEffect(() => {
        if (!open) return;
        const onKey = (event: KeyboardEvent): void => {
            if (event.key === 'Escape') setOpen(false);
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [open]);
    React.useEffect(() => {
        if (externalOpen) setOpen(false);
    }, [externalOpen]);

    return (
        /* 不在这里开 `relative`：菜单要跟输入框**同宽**（2026-12-12 用户），
           所以定位上下文交给外层那个包住整个输入区的 `relative`，
           否则 `w-full` 只能拿到这颗小按钮的宽。 */
        <div>
            <InputGroupButton
                size="icon-sm"
                title="添加（附件 / 技能 / 工作流）"
                onClick={() => {
                    const next = !open;
                    setOpen(next);
                    if (next) {
                        setStage('main');
                        // 收起/重开时清掉上一轮悬停：卡片该回到「第一条」，不是上次那行
                        setHovered(null);
                        onOpen();
                    }
                }}
            >
                <Plus className="size-4" />
            </InputGroupButton>
            {open && stage === 'skills' ? (
                /* u103：技能选择器也用半屏弹层（与 slash/@/# 同一块壳、共用高度与中线宽度） */
                <PickerSheet
                    kind="skill"
                    label="技能"
                    height={sheetHeight}
                    onHeight={onSheetHeight}
                    splitWidth={splitWidth}
                    onSplitWidth={onSplitWidth}
                    filters={
                        <div className="flex shrink-0 items-center gap-1 border-b border-border px-2 py-1">
                            <button
                                type="button"
                                onMouseDown={(event) => event.preventDefault()}
                                onClick={() => setStage('main')}
                                className="shrink-0 rounded px-1.5 py-0.5 text-xs text-muted-foreground hover:bg-muted/60"
                            >
                                ‹ 返回
                            </button>
                            <input
                                value={skillQuery}
                                onChange={(event) => setSkillQuery(event.target.value)}
                                placeholder="过滤技能…"
                                className="min-w-0 flex-1 rounded-md border bg-background px-2 py-1 text-xs outline-none placeholder:text-muted-foreground focus-visible:border-ring"
                            />
                        </div>
                    }
                    list={
                        skillHits.length === 0 ? (
                            <div className="px-3 py-2 text-xs text-muted-foreground">
                                {skills.length === 0 ? '这个目录下没有技能' : '没有匹配的技能'}
                            </div>
                        ) : (
                            <div className="min-w-0">
                                {skillHits.map((hit) => {
                                    const skill = hit.skill;
                                    return (
                                        <button
                                            key={skill.name}
                                            type="button"
                                            // 插进去的是 `/skill:<名> `：与服务端认的命令完全同一串
                                            onClick={() => {
                                                onInsert(skillCommand(skill.name));
                                                setOpen(false);
                                            }}
                                            title={`${skill.path}\n（${skill.source}）`}
                                            onMouseEnter={() => setHovered(skill)}
                                            onFocus={() => setHovered(skill)}
                                            className="flex w-max min-w-full items-baseline gap-2 whitespace-nowrap px-3 py-1.5 text-left text-xs hover:bg-muted/60"
                                        >
                                            <span className="font-mono">
                                                <HighlightedText
                                                    text={skill.name}
                                                    ranges={displayNameRanges(hit)}
                                                />
                                            </span>
                                            {skill.desc !== '' && (
                                                <span className="shrink-0 text-xs text-muted-foreground">
                                                    <HighlightedText
                                                        text={skill.desc}
                                                        ranges={hit.descRanges}
                                                    />
                                                </span>
                                            )}
                                            <span className="shrink-0 text-xs text-muted-foreground">
                                                {skill.source}
                                            </span>
                                        </button>
                                    );
                                })}
                            </div>
                        )
                    }
                    onClose={() => setOpen(false)}
                    detail={
                        detail !== null ? (
                            <SkillDetailPane
                                skill={detail}
                                nameRanges={detailHit === undefined ? [] : displayNameRanges(detailHit)}
                                descRanges={detailHit?.descRanges ?? []}
                            />
                        ) : (
                            <div className="text-xs text-muted-foreground">没有匹配的技能</div>
                        )
                    }
                />
            ) : open ? (
                /* 与输入框同宽（2026-12-12 用户）的二级菜单（附件 / 使用技能入口） */
                <div className="absolute inset-x-0 bottom-full z-30 mb-1 rounded-lg border bg-popover p-1 shadow-md">
                    <button
                        type="button"
                        disabled={attachDisabled}
                        onClick={() => {
                            onAttach();
                            setOpen(false);
                        }}
                        className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs hover:bg-muted/60 disabled:opacity-50"
                    >
                        <Paperclip className="size-3.5" />
                        添加附件
                    </button>
                    {skills.length > 0 && (
                        <button
                            type="button"
                            onClick={() => setStage('skills')}
                            className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs hover:bg-muted/60"
                        >
                            <Sparkles className="size-3.5" />
                            使用技能
                            <span className="ml-auto text-muted-foreground">{skills.length} ›</span>
                        </button>
                    )}
                    {modeChip !== undefined && (
                        <div className="mt-1 flex items-center gap-2 border-t px-2 pt-1.5 pb-1">
                            <span className="shrink-0 text-xs text-muted-foreground">对话模式</span>
                            <span className="ml-auto flex min-w-0 items-center">{modeChip}</span>
                        </div>
                    )}
                </div>
            ) : null}
        </div>
    );
}

/**
 * 工作流控制 view（2026-12-01）：顺序条 + 时间序列 + 继续/停止。
 *
 * 数据两源、都不新开 RPC：
 *   · `chat.data`（server 每次推进都写回）：steps / stepBots / cursor / round / status；
 *   · `items`（本房间的消息流）：步骤 bot 说的话 = 节点事件（提示词由宿主以 bot 身份发，
 *     用开头那句「你在跑一个工作流的第 N/M 步」认出来并排除）。
 */
