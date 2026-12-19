// Surface.tsx —— shadcn 面：**不引 chat 框架的 runtime**，只用 @diy-agent/ui-shadcn 的组件层。
//
// 分组语义在 chat-core.buildTimeline、状态在 ConversationStore；这里只写「怎么画」。
// 与 astryx 面的关系：两面共用 shared.ts 的纯映射（工具行 target / parts 分组）与
// components/ 里的业务件（AskCard / BotAvatar / Markdown / RunningIndicator …），
// 差别只在「用谁的组件拼外壳」。
//
// 2026-11-25：从「全裸 Tailwind」收敛到官方会话形态 ——
//   · 消息 → `Message` / `MessageAvatar` / `MessageHeader`，气泡 → `Bubble`；
//   · 输入区 → `InputGroup` / `InputGroupTextarea` / `InputGroupAddon`；
//   · 滚动 → `MessageScroller`（autoScroll + scrollAnchor），**不再是手写的贴底跟随 + 补窗**；
//   · 字号回到 `text-xs` / `text-sm` 两档（不再 `text-[13px]` 这种任意值）。
// 规范见仓根 `DESIGN.md`；改这里之前先看它。
//
// 唯一保留的手写元素是 `MentionMenu` 的 `<ul>/<li>/<button role="option">`：
// 它是 listbox 语义（role=option + aria-selected + 键盘上下选），而 `Button` 自带 role/样式
// 会与 option 语义打架；这里手写是为了可访问性，不是因为组件层不够用。

import {
    Hourglass,
    Paperclip,
    Sparkles,
    Plus,
    Send,
    Square,
    Terminal as TerminalIcon,
} from 'lucide-react';
import * as React from 'react';

import { skillCommand, useSkills, type SkillRow } from '../../skills';
import { loopSlashItems } from '../../loopCommands';
import { ComposerEditor, type ComposerEditorHandle } from '../../composer/composerEditor';
import { WorkModeChip } from '../../components/WorkModeChip';
import { applyWorkMode, loadWorkMode, saveWorkMode, type WorkModeState } from '../../workModes';
import { slashTriggerOf } from '../../composer/slashTrigger';

import {
    buildTimeline,
    completeMention,
    filterMentionCandidates,
    jobOf,
    jobViewOfNotice,
    mentionQuery,
    moveActive,
    type MentionCandidate,
    type AttachmentRef,
    type TimelineEntry,
    type TimelinePart,
} from '@diy-agent/chat-core';
import {
    botDisplayName,
    canManualRetry,
    sourceLabelOf,
    type ErrorFacts,
    type EventSource,
} from '@diy-agent/chat-core';

import {
    Bubble,
    BubbleContent,
    Button,
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
    InputGroup,
    InputGroupAddon,
    InputGroupButton,
    Message,
    MessageAvatar,
    MessageContent,
    MessageHeader,
    MessageScroller,
    MessageScrollerButton,
    MessageScrollerContent,
    MessageScrollerItem,
    MessageScrollerProvider,
    MessageScrollerViewport,
    useMessageScroller,
    Marker,
    MarkerContent,
    Textarea,
} from '@diy-agent/ui-shadcn';


import { AskCard } from '../../components/AskCard';
import { TraceLedger } from '../../components/TraceLedger';
import { NextRequestView } from '../../components/NextRequestView';
import { DEFAULT_CONVERSATION_VIEW, type ConversationView } from '../../view';
import { AuthorName } from '../../components/AuthorName';
import { ScopeBadge } from '../../components/ScopeBadge';
import { OriginTag } from '../../components/OriginTag';
import { takeLocate } from '../../originLocate';
import { AttachmentsRow } from '../../components/AttachmentsRow';
import { MessageAttachments } from '../../components/MessageAttachments';
import { UserMessageText } from '../../components/SkillCitation';
import { useComposerAttachments } from '../../components/useComposerAttachments';
import { acceptsImages, modelLabel } from '../../models';
import { CopyButton } from '../../components/CopyButton';
import { BotAvatar } from '../../components/BotAvatar';
import { flashAskCardWhenRendered, registerAskJumper } from '../../askJump';
import { openLinkInNewWindow } from '../../links';
import { ErrorBar } from '../../components/ErrorBar';
import { ErrorCard, ORIGIN_LABEL } from '../../components/ErrorCard';
import { JobCard } from '../../components/JobCard';
import { CompactRequestCard, CompactResultCard } from '../../components/CompactCard';
import { Markdown } from '../../components/Markdown';
import { ChatStatusBar } from '../../components/ChatStatusBar';
import { RetryButton } from '../../components/RetryButton';
import { LiveStatusLine } from '../../components/LiveStatusLine';
import { useDraft } from '../../drafts';
import { mentionIdsOf, setComposerMentions } from '../../composerMentions';
import { useMentionCandidates } from '../../mentions';
import {
    actions,
    conversationOf,
    diy2,
    openEntity,
    useBotProfiles,
    useProviders,
    useQueuedOf,
    useChats,
    useVisionModelKey,
    useStore,
    useBots,
} from '../../store';
import { addressOf } from '../../address';
import {
    ChatViewProvider,
    RawItemsContext,
    ThreadViewport,
    type ChatViewPorts,
} from '@diy-agent/agent-ui-shadcn';
import type { Item } from '../../model';
import type { FenceAction } from '../../extensions/fences';

/**
 * 围栏渲染器里的 UI 操作（A2UI 按钮等）→ 当作一条人消息发回房间。
 *
 * 形状是通用的 `{name, context}`（见 extensions/fences.tsx）；这里把它拍成一句给 bot 读的话
 * （带 context 的 JSON），下一轮 bot 可以据此回 `updateComponents` / `updateDataModel`。
 * 没有 chatId（预览件）就没有回调。
 */
function fenceActionSender(chatId: string | undefined): ((action: FenceAction) => void) | undefined {
    if (chatId === undefined) return undefined;
    return (action) => {
        const context = JSON.stringify(action.context ?? {});
        void conversationOf(chatId).send(`（UI 操作）${action.name} ${context}`);
    };
}

/** 过程组里的 Markdown 端口：legacy 链接策略挂上（其余透传） */
const ChatViewMarkdown: NonNullable<ChatViewPorts['Markdown']> = (props) => (
    <Markdown {...props} onLinkClick={openLinkInNewWindow} />
);

/** @ 候选浮层：键盘可达（上下选、Enter/Tab 确认、Esc 关），鼠标也能点 */
/**
 * 子序列匹配（对齐 VS Code 命令面板）：输入的每个字符按顺序出现在目标里就算命中。
 *
 * 为什么不是前缀匹配：用户记得的是名字里的几个字母，前缀匹配容易让人以为没有那个命令。
 */
function fuzzyMatch(query: string, target: string): boolean {
    const q = query.toLowerCase();
    if (q === '') return true;
    const t = target.toLowerCase();
    let i = 0;
    for (const ch of t) {
        if (ch === q[i]) i += 1;
        if (i === q.length) return true;
    }
    return false;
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
function SkillDetailCard({ skill }: { skill: SkillRow }): React.JSX.Element {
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

function MentionMenu({
    candidates,
    activeIndex,
    onPick,
    onHover,
}: {
    candidates: readonly MentionCandidate[];
    activeIndex: number;
    onPick: (name: string) => void;
    onHover: (index: number) => void;
}) {
    // 高亮跟着滚（与 / 命令那个列表同一个毛病：选到下面几行时不会自动滚）
    const listRef = React.useRef<HTMLUListElement | null>(null);
    React.useEffect(() => {
        listRef.current
            ?.querySelector<HTMLElement>(`[data-mention-index="${activeIndex}"]`)
            ?.scrollIntoView({ block: 'nearest' });
    }, [activeIndex]);
    if (candidates.length === 0) {
        return (
            <div className="absolute inset-x-0 bottom-full mb-1 rounded-md border bg-popover px-2.5 py-1.5 text-xs text-muted-foreground shadow-md">
                没有匹配的成员
            </div>
        );
    }
    return (
        <ul
            ref={listRef}
            role="listbox"
            /* 与输入框同宽（2026-12-12 用户：选项卡列表要和输入框一样宽）——
               `left-0 right-0` 对着外层那个 `relative`（整个输入区），不是这里的小盒子。 */
            className="absolute inset-x-0 bottom-full mb-1 max-h-56 overflow-y-auto rounded-md border bg-popover py-1 shadow-md"
        >
            {candidates.map((candidate, index) => (
                <li key={candidate.id}>
                    <button
                        role="option"
                        data-mention-index={index}
                        aria-selected={index === activeIndex}
                        onMouseEnter={() => onHover(index)}
                        // mousedown 而不是 click：click 之前 textarea 会先失焦，光标位置就丢了
                        onMouseDown={(event) => {
                            event.preventDefault();
                            onPick(candidate.name);
                        }}
                        className={`flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-xs ${
                            index === activeIndex ? 'bg-accent text-foreground' : 'hover:bg-muted/60'
                        }`}
                    >
                        <span className="size-1.5 rounded-full" style={{ background: candidate.color }} />
                        <span className="truncate">{candidate.name}</span>
                        {candidate.isOwner && <span className="ml-auto text-xs text-muted-foreground">owner</span>}
                    </button>
                </li>
            ))}
        </ul>
    );
}

function Composer({
    conversation,
    chatId,
    running,
    extras,
    above,
}: {
    conversation: ReturnType<typeof conversationOf>;
    chatId: string;
    running: boolean;
    /** 输入框底栏那一行（上下文 / 模型 / 作业）—— 壳层给，surface 只负责摆位置 */
    extras?: React.ReactNode;
    /** 输入框**上方**的块 —— 与待发附件同一区域，在这儿最近 */
    above?: React.ReactNode;
}) {
    const draft = useDraft(chatId, 'composer');
    const [submitting, setSubmitting] = React.useState(false);
    /**
     * 工作方式（本地状态，按房间持久化）：引擎只给 step_next，规范来自外部 —
     * 选 skill（发 `/skill:<名>` 由服务端展开 SKILL.md）或自定义一段文本（贴文末）。
     */
    const [workMode, setWorkMode] = React.useState<WorkModeState>(() => loadWorkMode(chatId));
    React.useEffect(() => {
        setWorkMode(loadWorkMode(chatId));
    }, [chatId]);
    const updateWorkMode = (next: WorkModeState): void => {
        setWorkMode(next);
        saveWorkMode(chatId, next);
    };
    const [customOpen, setCustomOpen] = React.useState(false);
    const [customDraft, setCustomDraft] = React.useState('');
    const openCustomEditor = (): void => {
        setCustomDraft(workMode.kind === 'custom' ? workMode.text : '');
        setCustomOpen(true);
    };
    const saveCustomEditor = (): void => {
        const rule = customDraft.trim();
        updateWorkMode(rule === '' ? { kind: 'normal' } : { kind: 'custom', text: rule });
        setCustomOpen(false);
    };
    /**
     * 输入框的编程接口（ComposerEditor 暴露的 handle）：插入 chip / 纯文本、聚焦、取文本。
     *
     * 为什么不再是 `textareaRef`：`<textarea>` 只能整份换文本，而技能命令要变成**一个节点**（chip）。
     */
    const editorRef = React.useRef<ComposerEditorHandle | null>(null);
    const candidates = useMentionCandidates(chatId);
    /** 技能清单（`+` 菜单与 `/skill:` 补全共用；按房间缓存，只拉一次） */
    const skills = useSkills(chatId);
    // 底栏的「当前对话对象」读这里：输入框里 @ 谁就跟谁（发送后 draft 清空 → 自动回主 bot）
    React.useEffect(() => {
        setComposerMentions(chatId, mentionIdsOf(draft.text, candidates));
    }, [draft.text, candidates, chatId]);
    // 粘贴 / 拖拽 / 选图：上传在**发送之前**（失败的图还能重试，不会变成气泡里的裂图）
    const attachments = useComposerAttachments(conversation, chatId);
    const fileInputRef = React.useRef<HTMLInputElement | null>(null);
    // 贴了图、但当前模型不收图 —— 发之前就说清楚，别等上游 400（服务端也会兜一层）
    const chats = useChats();
    const providers = useProviders();
    const visionModelKey = useVisionModelKey();
    // 模型键在**角色**上（房间级 modelKey 已于 2026-11-27 退役）：
    // 取这个房间主成员对应的机器人配置，没有就空串（= 跟随默认模型）
    const botProfiles = useBotProfiles();
    const chat = chats.find((item) => item.id === chatId);
    const modelKeyOfChat =
        // 成员可能是实例 id（`bot-<领域>`）：优先用它带的 profileId，老库没有就退回 botId
        botProfiles.find((profile) => profile.id === chat?.botId)?.modelKey ?? '';
    // read_image 优先用全局 visionModel；没配置才看当前模型。当前模型只收文字
    // 不再等于「图不可读」—— 只要 visionModel 是 image-capable 就仍然能读。
    const visionKey = visionModelKey !== '' ? visionModelKey : modelKeyOfChat;
    const noVision = attachments.items.length > 0 && !acceptsImages(providers, visionKey);

    /**
     * @ 补全的规则全在 chat-core（`mentionQuery` / `filterMentionCandidates` / `completeMention` /
     * `moveActive`）—— 那里是**单一真源**，因为两面必须给出同样的候选与同样的补全结果。
     * 这里只留两件 UI 自己的事：高亮第几个、以及「用户按过 Esc 就先别弹了」。
     */
    const query = mentionQuery(draft.text);
    const matches = React.useMemo(
        () => (query === null ? [] : filterMentionCandidates(candidates, query)),
        [candidates, query],
    );
    const [active, setActive] = React.useState(0);
    const [dismissed, setDismissed] = React.useState(false);
    const menuOpen = query !== null && !dismissed;

    // query 一变（继续打字 / 重打一个 @）高亮回到第一个
    React.useEffect(() => {
        setActive(0);
    }, [query]);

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
         * 匹配串里带上 description：用户记得的是「那个查日志的技能」，不是它的 kebab 名字，
         * 所以 `/log`、`/诊断` 也得能命中（子序列匹配）。
         */
        const skillItems = skills.map((skill) => ({
            value: skillCommand(skill.name),
            label: `/skill:${skill.name}`,
            match: `skill ${skill.name} ${skill.desc}`,
            hint: skill.desc,
            kind: 'skill' as const,
            // 挂着原行：选中项要在列表上方弹一张详情卡（名字 / 来源 / 完整 desc / 路径）
            skill,
        }));
        // `/loop:<策略>`：宿主驱动的 while 循环（敲 `/loo` 就命中）；命令是纯文本，不是技能 chip
        const loopItems = loopSlashItems(slashQuery, fuzzyMatch);
        return [...skillItems.filter((item) => fuzzyMatch(slashQuery, item.match)), ...loopItems];
    }, [slashQuery, skills]);
    const [slashActive, setSlashActive] = React.useState(0);
    const slashListRef = React.useRef<HTMLUListElement | null>(null);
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
    /** 当前高亮那条如果是技能就在上方给一张详情卡 */
    const activeSlashSkill: SkillRow | null = React.useMemo(() => {
        const picked = slashItems[slashActive] as { skill?: SkillRow } | undefined;
        return picked?.skill ?? null;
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
        // `/loop:<策略> ` 是普通文本命令（不是技能 chip）：删掉末尾查询后插文本，用户接着写任务
        const loop = /^\/loop:([a-z0-9-]+)\s*$/.exec(text);
        if (loop !== null) {
            if (editor !== null) {
                editor.insertText(text, options.replace === true ? slashTokenLength : 0);
            } else draft.setText(text);
            return;
        }
        if (options.replace === true && editor !== null) editor.clear();
        if (editor !== null) editor.insertText(text);
        else draft.setText(text);
    };

    const pickSlash = (value: string): void => {
        insertCommand(value, { replace: true });
    };

    const pick = (name: string) => {
        const next = completeMention(draft.text, name);
        draft.setText(next);
        setDismissed(false);
        setActive(0);
        // 补全插在末尾，光标跟过去（Editor 的 value 同步会把光标放到末尾）
        requestAnimationFrame(() => editorRef.current?.focus());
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
        // 工作方式拼正文（普通原样 / 技能置顶 `/skill:` / 自定义贴文末）；草稿比对的仍是用户原文
        const outgoing = applyWorkMode(workMode, text);
        // 发送成功才清草稿与附件；失败两者都留着（用户能重发，不用重新贴一遍）
        void conversation
            .send(outgoing, attachments.refs)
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
    const handleKey = React.useCallback(
        (event: KeyboardEvent): void => {
            // IME 组合态：这里的回车 / Tab / 方向键都是输入法自己的，先让它上屏 / 选词
            if (event.isComposing) return;
            // 斜杠菜单：上下选、Enter/Tab 确认、Esc 收起（不把前面已经写好的正文清掉）
            if (!menuOpen && !dismissed && slashItems.length > 0) {
                if (event.key === 'Escape') {
                    event.preventDefault();
                    setDismissed(true);
                    return;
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
                    return;
                }
                if (event.key === 'Enter' || event.key === 'Tab') {
                    const picked = slashItems[slashActive];
                    if (picked !== undefined) {
                        event.preventDefault();
                        pickSlash(picked.value);
                        return;
                    }
                }
            }
            // 浮层开着时：上下选、Enter/Tab 确认、Esc 关。这几键不能落到「发送」上。
            if (menuOpen) {
                if (event.key === 'Escape') {
                    event.preventDefault();
                    setDismissed(true);
                    return;
                }
                if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                    if (matches.length === 0) return;
                    event.preventDefault();
                    setActive((current) =>
                        moveActive(current, event.key === 'ArrowDown' ? 1 : -1, matches.length),
                    );
                    return;
                }
                if (event.key === 'Enter' || event.key === 'Tab') {
                    const picked = matches[active];
                    if (picked !== undefined) {
                        event.preventDefault();
                        pick(picked.name);
                        return;
                    }
                }
            }
            // IME 组字中的 Enter 是上屏，不是发送（上面已经 return 过；这里再挡一次原生事件）
            if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
                event.preventDefault();
                send();
            }
        },
        [menuOpen, dismissed, slashItems, slashActive, matches, active, pickSlash, pick, send, draft],
    );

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
            <AttachmentsRow items={attachments.items} onRemove={attachments.remove} busy={attachments.busy} />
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
                {menuOpen && (
                    <MentionMenu candidates={matches} activeIndex={active} onPick={pick} onHover={setActive} />
                )}
                {!menuOpen && !dismissed && slashQuery !== null && slashItems.length > 0 && (
                    /* 主从：**列表在上、详情在下**（2026-12-12 用户第二轮：list 放上面、detail 放下面） */
                    <div className="absolute inset-x-0 bottom-full mb-1 flex flex-col gap-1">
                    <ul
                        ref={slashListRef}
                        role="listbox"
                        /* 与输入框**同宽** + 横竖都能滚（2026-12-12 用户：行不折行、列表跟输入框一样宽）。
                           不靠 `w-max`：那会让菜单比输入框宽/窄 —— 宽度只有输入区说了算。 */
                        className="max-h-56 overflow-auto rounded-md border bg-popover py-1 shadow-md"
                    >
                        {slashItems.map((item, index) => (
                            <li key={item.value}>
                                <button
                                    role="option"
                                    data-slash-index={index}
                                    aria-selected={index === slashActive}
                                    onMouseEnter={() => setSlashActive(index)}
                                    onMouseDown={(event) => {
                                        event.preventDefault();
                                        pickSlash(item.value);
                                    }}
                                    className={`flex w-full items-baseline gap-2 whitespace-nowrap px-2.5 py-1.5 text-left text-xs ${
                                        index === slashActive ? 'bg-accent text-foreground' : 'hover:bg-muted/60'
                                    }`}
                                >
                                    <span className="font-mono">{item.label}</span>
                                    <span className="text-muted-foreground">{item.hint}</span>
                                </button>
                            </li>
                        ))}
                    </ul>
                        {activeSlashSkill !== null && <SkillDetailCard skill={activeSlashSkill} />}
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
                                attachDisabled={!attachments.supported || submitting}
                                onAttach={() => fileInputRef.current?.click()}
                                onInsert={insertCommand}
                            />
                        </InputGroupAddon>
                        <ComposerEditor
                            value={draft.text}
                            onChange={(text) => {
                                draft.setText(text);
                                setDismissed(false);
                            }}
                            onKey={handleKey}
                            placeholder="和这个实体对话…（@ 选 bot、粘贴/拖入图片）"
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
                            <InputGroupButton size="icon-sm" title="停止生成" onClick={() => conversation.cancel()}>
                                <Square className="size-4" />
                            </InputGroupButton>
                        ) : (
                            <InputGroupButton
                                size="icon-sm"
                                title="发送"
                                disabled={(draft.text.trim() === '' && attachments.refs === undefined) || submitting}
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
                        <div className="flex w-full flex-wrap items-center gap-1">
                            <WorkModeChip
                                value={workMode}
                                skills={skills}
                                onChange={updateWorkMode}
                                onEditCustom={openCustomEditor}
                            />
                            {extras}
                        </div>
                    </InputGroupAddon>
                </InputGroup>
            </div>
            <Dialog
                open={customOpen}
                onOpenChange={(open) => {
                    if (!open) setCustomOpen(false);
                }}
            >
                <DialogContent className="sm:max-w-lg">
                    <DialogHeader>
                        <DialogTitle>自定义工作规范</DialogTitle>
                        <DialogDescription>
                            这段文字会接在你发的消息后面交给模型当工作规范（分步、判据、退回规则……）。留空保存 = 普通对话。
                        </DialogDescription>
                    </DialogHeader>
                    <Textarea
                        value={customDraft}
                        onChange={(event) => setCustomDraft(event.target.value)}
                        rows={8}
                        placeholder="例：每轮只做一步……"
                        className="min-h-32 text-xs"
                    />
                    <DialogFooter>
                        <Button variant="ghost" onClick={() => setCustomOpen(false)}>
                            取消
                        </Button>
                        <Button onClick={saveCustomEditor}>保存</Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>
        </div>
    );
}

/**
 * 输入区左边那颗 **+**：附件与工作流的二级菜单（2026-12-03）。
 *
 * 为什么合成一个：两个独立按钮把输入区挤满，而它们都是「往这次对话里加东西」——
 * 一个入口、点开再分，是这一排该有的密度。
 */
function PlusMenu({
    onAttach,
    attachDisabled,
    onInsert,
    skills,
}: {
    onAttach: () => void;
    attachDisabled: boolean;
    onInsert: (text: string) => void;
    /** 当前房间能用的技能（`+` 菜单是发现路径，斜杠是熟练后的快路） */
    skills: readonly SkillRow[];
}): React.JSX.Element {
    const [open, setOpen] = React.useState(false);
    const [stage, setStage] = React.useState<'main' | 'skills'>('main');
    /** 技能那一屏的过滤词（技能动辄几十个，不给人一个输入框就只能滚） */
    const [skillQuery, setSkillQuery] = React.useState('');
    const skillMatches = React.useMemo(
        () => skills.filter((skill) => fuzzyMatch(skillQuery, `${skill.name} ${skill.desc}`)),
        [skills, skillQuery],
    );
    /*
     * 主从（2026-12-12 用户）：「每个选择能否在 list 顶部再显示一个详细信息卡片，
     * 包括其所在目录完整描述等信息？list + detail 主从结构」
     *
     * `hovered` 由鼠标悬停给；没有悬停时就用过滤后的第一条 —— 卡片永远有东西可看。
     */
    const [hovered, setHovered] = React.useState<SkillRow | null>(null);
    const detail = hovered ?? skillMatches[0] ?? null;


    return (
        /* 不在这里开 `relative`：菜单要跟输入框**同宽**（2026-12-12 用户），
           所以定位上下文交给外层那个包住整个输入区的 `relative`，
           否则 `w-full` 只能拿到这颗小按钮的宽。 */
        <div>
            <InputGroupButton
                size="icon-sm"
                title="添加（附件 / 技能 / 工作流）"
                onClick={() => {
                    setOpen((value) => !value);
                    setStage('main');
                    // 收起/重开时清掉上一轮悬停：卡片该回到「第一条」，不是上次那行
                    setHovered(null);
                }}
            >
                <Plus className="size-4" />
            </InputGroupButton>
            {open && (
                /* 与输入框同宽（2026-12-12 用户）；技能那一屏行不折行，长了横着滚 */
                <div className="absolute inset-x-0 bottom-full z-30 mb-1 rounded-lg border bg-popover p-1 shadow-md">
                    {stage === 'main' ? (
                        <>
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
                        </>
                    ) : stage === 'skills' ? (
                        <>
                            <button
                                type="button"
                                onClick={() => setStage('main')}
                                className="flex w-full items-center gap-1 rounded-md px-2 py-1 text-left text-xs text-muted-foreground hover:bg-muted/60"
                            >
                                ‹ 返回
                            </button>
                            {/* 过滤框：照 shadcn 的 input，但只占一行高（菜单里不做带框的大控件） */}
                            <input
                                value={skillQuery}
                                onChange={(event) => setSkillQuery(event.target.value)}
                                placeholder="过滤技能…"
                                className="mb-1 w-full rounded-md border bg-background px-2 py-1 text-xs outline-none placeholder:text-muted-foreground focus-visible:border-ring"
                            />
                            {/* 横竖都能滚：行**不折行**（一折就把每行撑成两行，列表变一坨） */}
                            <div className="max-h-64 overflow-auto">
                                {skillMatches.length === 0 ? (
                                    <div className="px-2 py-1.5 text-xs text-muted-foreground">
                                        {skills.length === 0 ? '这个目录下没有技能' : '没有匹配的技能'}
                                    </div>
                                ) : (
                                    skillMatches.map((skill) => (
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
                                            className="flex w-max min-w-full items-baseline gap-2 whitespace-nowrap rounded-md px-2 py-1.5 text-left text-xs hover:bg-muted/60"
                                        >
                                            <span className="font-mono">{skill.name}</span>
                                            {skill.desc !== '' && (
                                                <span className="text-xs text-muted-foreground">{skill.desc}</span>
                                            )}
                                            <span className="shrink-0 text-xs text-muted-foreground">
                                                {skill.source}
                                            </span>
                                        </button>
                                    ))
                                )}
                            </div>
                            {/* 详情在**列表下方**（2026-12-12 用户：list 放上面、detail 放下面） */}
                            {detail !== null && <SkillDetailCard skill={detail} />}
                        </>
                    ) : null}
                </div>
            )}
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

export function ShadcnSurface({
    targetId,
    composerExtras,
    composerAbove,
    locate,
    view,
}: {
    targetId: string;
    /** 会话区看哪一面（缺省「对话」）；由宿主（工作台的区域视图）给，理由见 `../../view.ts` */
    view?: ConversationView;
    composerExtras?: React.ReactNode;
    /** 输入框**上方**的块（工作流：bot 参数卡） */
    composerAbove?: React.ReactNode;
    /** 外部定位：滚到某条消息并高亮（工作流左栏点工作卡 → 右栏对应轮次） */
    locate?: { itemId: string; seq: number } | undefined;
}) {
    const shell = useStore();
    // 「对话 / 执行」看哪一面（u30）。**由宿主给**（工作台的两个区域视图），不在这里存状态。
    const conversationView = view ?? DEFAULT_CONVERSATION_VIEW;
    // 这个房间自己的排队数（`queued` / `delivering`）。聊天窗口是**事实的来源**：
    // 侧栏那颗沙漏、标题栏那颗 queued 胶囊都是它的投影 —— 所以这里也得有，
    // 否则用户看得见「别处在排队」却在自己正在看的窗口里找不到原因（用户 2026-11-27）。
    const queued = useQueuedOf(targetId);
    const conversation = conversationOf(targetId);
    const state = React.useSyncExternalStore(conversation.subscribe, conversation.get, conversation.get);

    const providers = useProviders();
    const bots = useBots();
    const chatViewPorts = React.useMemo<ChatViewPorts>(() => {
        const fenceAction = fenceActionSender(targetId);
        return {
            authorName: (author) =>
                author === undefined ? 'bot' : botDisplayName(bots, author.id, targetId, author.name),
            modelLabel: (modelKey) => modelLabel(providers, modelKey),
            originLabel: (origin) => ORIGIN_LABEL[origin],
            loadReasoning: (botId, turn) =>
                fetch(`/api/reasoning?bot=${encodeURIComponent(botId)}&turn=${String(turn)}`).then((response) =>
                    response.ok ? response.text() : Promise.reject(new Error('no')),
                ),
            loadToolOutput: async ({ id, bytes }) => {
                const url = `/api/tool-output?call=${encodeURIComponent(id)}`;
                if ((bytes ?? 0) > 2 * 1024 * 1024) {
                    window.open(url, '_blank', 'noopener');
                    return '[原文超过 2 MB，已在新窗口打开]';
                }
                return (await fetch(url)).text();
            },
            readAttachment: (ref) =>
                conversation.readAttachment?.(ref) ?? Promise.reject(new Error('当前后端不支持附件')),
            ...(fenceAction === undefined ? {} : { fenceAction }),
            takeLocate,
            registerAskJumper: (jumper) => {
                registerAskJumper('shadcn', jumper);
                return () => registerAskJumper('shadcn', undefined);
            },
            flashAskCard: flashAskCardWhenRendered,
            Markdown: ChatViewMarkdown,
            MessageAttachments,
            JobCard,
            CompactResultCard,
            ErrorCard,
            AskCard,
            UserMessageText,
            BotAvatar,
            ScopeBadge,
            OriginTag,
            RetryButton,
        };
    }, [targetId, providers, bots, conversation]);

    // 停某个成员：入口在「那一轮的底行」（房间状态条不再重复谁在跑）
    const stopBot = React.useCallback((botId: string) => conversation.stop(botId), [conversation]);

    const entries = React.useMemo(
        () =>
            buildTimeline(state.items, state.deliveries, shell.bots, {
                speaking: state.speaking,
                asks: state.asks,
                answered: state.answered,
                turns: state.turns,
                // 本房间的 bot 显示名统一成 `bot`（用户 2026-12-10：「发给：」要显示 bot 名）
                chatId: targetId,
            }),
        [
            state.items,
            state.deliveries,
            shell.bots,
            state.speaking,
            state.asks,
            state.answered,
            // 轮次时刻 / 结算随 turns 变化：漏了它，收尾时底部行不会从「已用」换成结算
            state.turns,
        ],
    );

    /** 原始条目按 id 索引（系统卡「源代码」用）：`state.items` 就是库里的 Item 原文 */
    const rawItemById = React.useMemo(
        () => new Map(state.items.map((item) => [item.id, item] as const)),
        [state.items],
    );

    /**
     * 每一轮「人说的那句话」（u98）：`turnId → 第一条 human 的 chat`。
     *
     * 为什么在客户端算：条目本来就在手上（`state.items`），为一行文字再开一个后端接口
     * 不值；而执行视图的行本来就是按 `turnId` 分组的，这一份直接对得上。
     * 只认 `author.role === 'human'` —— bot 的 chat 不是「人说的」。
     */
    const turnPrompts = React.useMemo(() => {
        const map: Record<string, string> = {};
        for (const item of state.items) {
            if (item.type !== 'chat') continue;
            if (item.author?.role !== 'human') continue;
            const text = item.data.text.trim();
            if (text === '') continue;
            // 第一条（最早）就是发起这一轮的那句；同一轮后面再说的不算「开场」
            if (map[item.turnId] === undefined) map[item.turnId] = text;
        }
        return map;
    }, [state.items]);

    /**
     * 工具**条目**（u100）：实时（`running` → `ok`/`error`）+ 完整入参。
     *
     * 执行视图的行原本全来自 span，而 span 是**工具结束后**才导出的 —— 于是「正在跑的 bash」
     * 在那里根本不存在。条目这边是实时的，`callId` 就是 span 上的 `gen_ai.tool.call.id`，
     * 两边靠它对齐（结束后的那一行仍由 span 给，带耗时）。
     */
    const toolItems = React.useMemo(
        () =>
            state.items.flatMap((item) =>
                item.type === 'tool'
                    ? [
                          {
                              callId: item.id,
                              turnId: item.turnId,
                              name: item.data.name,
                              ...(item.data.args === undefined ? {} : { args: item.data.args }),
                              state: item.data.state,
                              at: item.at,
                              ...(item.data.error === undefined ? {} : { error: item.data.error.message }),
                          },
                      ]
                    : [],
            ),
        [state.items],
    );

    /**
     * 运行中的状态行（u104，用户 2026-12-13：「这个动态提示行会因为显示字数行数变化产生跳动，
     * 把它变成固定在输入框上边沿的固定栏」）。
     *
     * 它原来是挂在**列表末尾那条 `typing` 占位条目**上的 —— 占位条目会随着本轮消息的出现被
     * 新建 / 替换，状态行就跟着上下跳。现在把**位置**交给输入框上沿（`Composer` 的 `above`
     * 插槽）：那一块永远在同一个位置，只换里面的字。
     */
    const liveEntry = [...entries].reverse().find((entry) => entry.kind === 'typing');

    // 形状沿用 main 的 `inner`（不是直接 return JSX）：合并时这里长过一次东西，
    // 留着这个变量名下次再长出「return 之前还要做点什么」时不用再改一遍缩进。
    // 原来的 `sessions` / `refreshSessions` 随 `CompactCutBar` 一起去掉了（2026-12-06）。
    /** 滚动内容的第一条（有更早的消息可加载时才有）—— 见上面那段注释 */
    const olderHint =
        state.truncated === true ? (
            <button
                onClick={() => conversation.loadMore()}
                title="每次加载当前的再一倍（不是一次全量）"
                className="my-1 w-full rounded border border-border px-2 py-1 text-left text-xs text-muted-foreground hover:bg-muted/60"
            >
                上面还有 {Math.max(0, (state.totalItems ?? 0) - state.items.length)} 条更早的消息未加载 ·
                点此再加载一倍
            </button>
        ) : null;
    const inner = (
        <ChatViewProvider ports={chatViewPorts}>
        <div className="flex min-h-0 flex-1 flex-col">
            {state.error !== undefined && state.error !== '' && (
                <ErrorBar error={state.error} onRetry={conversation.reload} />
            )}
            {/*
             * 历史分页（2026-11-26）：服务端默认只发最近 400 条 —— 6000+ 条的房间里
             * 全量回包 5.7 MB，JSON.parse + 渲染就是 2~5 秒的长任务（切任务/点输入框卡）。
             *
             * 点它**不要再一次全量**（那是给“几百兆的会话”留的最大一个坑）：`loadMore`
             * 每次把窗口翻一倍，回包永远可控；真要看到头就多点几下。
             *
             * 外面那层「顶部常驻」容器随 `CompactCutBar` 一起删了（2026-12-06）：那条
             * 「更早的内容已压缩」常驻横幅每进一次房间都占掉两行，而压缩状态在**压缩结论卡**
             * 与**上下文面板**里都查得到 —— 一条常驻横幅不是唯一的入口。
             */}
            {/*
             * 「上面还有 N 条更早的消息未加载」不再挂在列表**上方**（用户 2026-12-09：
             * 「不要总显示，占地方」）—— 它现在是滚动内容里的**第一条**：只有翻到顶上才看得见，
             * 贴着底部跟进时不可见。构造好交给 ThreadViewport。
             */}
            {/*
             * 滚动的「谁说了算」交给 MessageScroller：
             *   · autoScroll —— 人在底部时跟随新内容，上翻就不打扰；
             *   · defaultScrollPosition="last-anchor" —— 进来先定位到最后一条用户消息；
             *   · scrollAnchor 挂在用户回合上（见 MessageList）—— 新问题落顶部、回复在它下面长。
             * 以前这套（贴底跟随 + 回底按钮 + 补窗）是手写的 40 行 state + ref。
             */}
            {/*
             * 视图分支（u30）：`chat` = 对话（气泡，给人读）；`trace` = 执行（事件账本，
             * 给排查读）。**两个视图看同一份数据** —— 账本的数字与对话里的结算行必须对得上，
             * 所以它也从 span（送模型的请求 / 工具调用）读，不另开一套来源 —— `chat.requests` 已于 2026-12-11 下线。
             *
             * trace 视图**不挂** MessageScroller：账本是自上而下的表格，套一层「贴底跟随」
             * 只会把人锁在底部（新的一轮插在顶部时最烦）。
             */}
            {conversationView === 'trace' ? (
                // 滚动由 TraceLedger **自己**管：它里面的表格才是真正要滚的那层（上面还有筛选/排序条），
                // 所以在那边接 MessageScroller（跟对话面同一套：贴底跟随 + 回到底部的箭头）。
                <div className="min-h-0 flex-1 overflow-hidden">
                    <TraceLedger chatId={targetId} prompts={turnPrompts} tools={toolItems} />
                </div>
            ) : conversationView === 'next' ? (
                <NextRequestView chatId={targetId} />
            ) : (
                <MessageScrollerProvider autoScroll defaultScrollPosition="last-anchor">
                    <MessageScroller className="relative min-h-0 flex-1">
                        <RawItemsContext.Provider value={rawItemById}>
                            <ThreadViewport
                                entries={entries}
                                chatId={targetId}
                                onStopBot={stopBot}
                                locate={locate}
                                olderHint={olderHint}
                            />
                        </RawItemsContext.Provider>
                        {/* 上翻看历史时的「回到最新」：显隐与位移动画自己管（data-active） */}
                        <MessageScrollerButton className="rounded-full" />
                    </MessageScroller>
                </MessageScrollerProvider>
            )}
            {/* 排队提示：只在真有投递排队时出现，一条细行，不折叠也不弹窗 ——
                它不是「要你动手」，是个「稍等」的说明（判据与侧栏那颗沙漏同源）。 */}
            {queued > 0 && (
                <div className="flex items-center gap-1.5 px-4 pb-1 text-xs text-muted-foreground">
                    <Hourglass className="size-3 shrink-0" />
                    <span>
                        <span className="tabular-nums">{queued}</span> 条消息排队中，等 bot 接收
                    </span>
                </div>
            )}
            {/* 房间状态一条道：谁在等你（待答提问）、谁没动（投递挂着）。
                **2026-11-27 补回**：这个组件（c5cc6442）从建立起只挂在 astryx 面，
                11-26 删 astryx 时随它一起消失，全仓零引用 —— 界面上「谁在等你 / 谁没动」
                就再没地方说了。位置按 d523bf81 定的口径：房间级唯一收容处，在底部一条。 */}
            <div className="px-4">
                <ChatStatusBar chatId={targetId} surfaceId="shadcn" />
            </div>
            <Composer
                conversation={conversation}
                chatId={targetId}
                running={state.running}
                extras={composerExtras}
                above={
                    <>
                        {composerAbove}
                        {/* 运行中的状态行固定在输入框上沿（u104）：位置不随消息列表变，只换里面的字 */}
                        {liveEntry === undefined ? null : (
                            <div data-live-status>
                                <LiveStatusLine
                                    entry={liveEntry}
                                    chatId={targetId}
                                    {...(liveEntry.author === undefined ? {} : { name: liveEntry.author.name })}
                                    onStopBot={stopBot}
                                />
                            </div>
                        )}
                    </>
                }
            />
        </div>
        </ChatViewProvider>
    );

    return inner;
}
