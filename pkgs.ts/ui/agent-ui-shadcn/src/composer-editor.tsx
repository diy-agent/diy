// composerEditor.tsx —— 输入框的富文本内核（Lexical），技能命令是**一个整体标签**。
//
// ── 为什么换掉 textarea（2026-12-12 用户选「引 Lexical（dsh 的路）」）──
//   `<textarea>` 里只有纯文本，`/skill:demo` 就是一串字符 —— 无论怎么调 CSS 都变不出
//   「可以整体删的一个节点」。要 chip 就得有真节点。
//
// ── 与 dsh 的关系 ──
//   dsh 的 `packages/client/ui-conversation/src/client/input/editor/` 是同一套思路：
//   Lexical + 自定义节点（`chip-node.tsx` / `command-chip-node.tsx`）+ 一个投影层
//   （`projection.ts`）把文档还原成 plain text。我们只取最小的一份：
//
//   · `SkillChipNode extends TextNode` + `setMode('token')`
//     token 是 Lexical **为这种「不可拆的原子文本」准备的原生能力**：
//     退格一次整个节点消失、方向键跨过它、输入不会插进它中间。
//     官方 mention 示例（Lexical playground 的 MentionNode）同形。
//   · 序列化 = `$getRoot().getTextContent()`（chip 的文本就是 `/skill:<名>`），
//     于是**服务端的展开逻辑一行都不用改** —— 它收到的仍然是那串命令。
//
// ── 为什么补一个「value 同步」 ──
//   输入框仍是受控的（草稿存在 store 里、发送后要清空、切房间要恢复），而 Lexical 自己
//   持有文档。两边只在**外部改动**时对账（`value` 与文档文本不一致 ⇒ 整份替换）。
//   自己打字引起的变化两边本来就一致，不会互相打架。

'use client';

import * as React from 'react';

import { LexicalComposer } from '@lexical/react/LexicalComposer';
import { ContentEditable } from '@lexical/react/LexicalContentEditable';
import { HistoryPlugin } from '@lexical/react/LexicalHistoryPlugin';
import { LexicalErrorBoundary } from '@lexical/react/LexicalErrorBoundary';
import { OnChangePlugin } from '@lexical/react/LexicalOnChangePlugin';
import { PlainTextPlugin } from '@lexical/react/LexicalPlainTextPlugin';
import { useLexicalComposerContext } from '@lexical/react/LexicalComposerContext';
import { isRefType, refLinkOf, refTokensOf, type RefType } from '@diy-agent/chat-core';
import {
    $createParagraphNode,
    $createTextNode,
    $getRoot,
    // 0.54 起 $insertNodes 在 lexical 根上（不在 @lexical/utils 里）
    $insertNodes,
    COMMAND_PRIORITY_HIGH,
    DecoratorNode,
    KEY_DOWN_COMMAND,
    TextNode,
    type EditorConfig,
    type EditorState,
    type LexicalEditor,
    type SerializedLexicalNode,
    type SerializedTextNode,
} from 'lexical';

/** chip 的 DOM 类名（样式在本包 styles.css 的 `.cn-skill-chip`，宿主 @import '@diy-agent/agent-ui-shadcn/styles.css'） */
const CHIP_CLASS = 'cn-skill-chip';

/**
 * 一条技能命令，作为**原子文本节点**。
 *
 * 为什么继承 TextNode 而不是 DecoratorNode：装饰器节点要自己处理 portal、光标落点、
 * 复制粘贴的序列化；而这里要的只是「一段不可拆的文本 + 一个样式」，token 模式原生就给了。
 */
export class SkillChipNode extends TextNode {
    static getType(): string {
        return 'skill-chip';
    }

    static clone(node: SkillChipNode): SkillChipNode {
        const copy = new SkillChipNode(node.__text, node.__key);
        // 模式是**节点自己的状态**，clone 出来的可写副本必须一样，否则编辑一次就「退化」成普通文本
        copy.setMode('token');
        return copy;
    }

    createDOM(config: EditorConfig): HTMLElement {
        const dom = super.createDOM(config);
        dom.classList.add(CHIP_CLASS);
        // 悬停看全串（chip 长了会被输入区宽度截断）
        const raw = super.getTextContent();
        const name = /^\/skills?:([A-Za-z0-9_.-]+)$/.exec(raw)?.[1] ?? raw;
        dom.setAttribute('title', raw);
        dom.setAttribute('data-skill', name);
        // 输入框 skill chip 悬停卡片（u100）：宿主按名字取技能正文，与消息历史同一个卡片
        dom.setAttribute('data-skill-name', name);
        return dom;
    }

    exportJSON(): SerializedTextNode {
        return { ...super.exportJSON(), type: 'skill-chip', version: 1 };
    }

    static importJSON(json: SerializedTextNode): SkillChipNode {
        // 历史恢复 / 粘贴回来时按 chip 重建（不是普通文本），否则一次 undo 就丢了「整体删」
        return $createSkillChipNode(json.text);
    }

    /**
     * 序列化（u95）：写进正文的是统一引用链接 `[/skill:<名>](ref:skill:<名>)`；
     * DOM 里仍显示节点自身的 `/skill:<名>`（`__text` 不变）。
     */
    getTextContent(): string {
        const raw = super.getTextContent();
        const name = /^\/skills?:([A-Za-z0-9_.-]+)$/.exec(raw)?.[1] ?? raw;
        return refLinkOf('skill', name, raw);
    }

    getTextContentSize(): number {
        return this.getTextContent().length;
    }
}

/** 建一个 chip（`/skill:<名>`，不带尾空格 —— 空格是后一个普通文本节点） */
export function $createSkillChipNode(text: string): SkillChipNode {
    return new SkillChipNode(text).setMode('token');
}

/** 提及 chip（任务 / 项目）的附加类名（排版跟 `.cn-skill-chip` 复用，只换个底色） */
const MENTION_CHIP_CLASS = 'cn-mention-chip';

/** DecoratorNode 序列化形状（文档状态存 kind/id/label；正文序列化由 getTextContent 给） */
export type SerializedMentionChipNode = SerializedLexicalNode & {
    kind: RefType;
    id: string;
    label: string;
};

/**
 * 一条提及（任务 / 项目），作为**富文本原子节点**（u41，2026-12-20 用户）。
 *
 * 为什么不再用 TextNode（u32 的 TaskChipNode）：用户明确说「选中菜单确定下来的不是纯文本，
 * 应该是一个富文本符号：类型+id …… 以后改 id / 改类型可以全文替换重构」。TextNode 的文本
 * 既用来显示又用来序列化，变不成「显示 @12、存 `[显示](mention:task:id)`」两回事；
 * DecoratorNode 天然分开：DOM 只画 chip，`getTextContent()` 给出 markdown 记号。
 *
 * 悬停卡片 / 点击导航由宿主（ChatViewComposer）通过 `[data-mention-kind]` 代理事件。
 */
export class MentionChipNode extends DecoratorNode<React.ReactElement> {
    __kind: RefType;
    __id: string;
    __label: string;

    constructor(kind: RefType, id: string, label: string, key?: string) {
        super(key);
        this.__kind = kind;
        this.__id = id;
        this.__label = label;
    }

    static getType(): string {
        return 'mention-chip';
    }

    static clone(node: MentionChipNode): MentionChipNode {
        return new MentionChipNode(node.__kind, node.__id, node.__label, node.__key);
    }

    getKind(): RefType {
        return this.getLatest().__kind;
    }

    getId(): string {
        return this.getLatest().__id;
    }

    getLabel(): string {
        return this.getLatest().__label;
    }

    createDOM(): HTMLElement {
        return document.createElement('span');
    }

    updateDOM(): boolean {
        // 节点内容不可变（改 kind/id/label = 新的节点）—— 不需要重建 DOM
        return false;
    }

    isInline(): boolean {
        return true;
    }

    /** 整段序列化 = markdown 提及记号（发出去存进消息正文的就是它） */
    getTextContent(): string {
        return refLinkOf(this.getKind(), this.getId(), this.getLabel());
    }

    getTextContentSize(): number {
        return this.getTextContent().length;
    }

    decorate(): React.ReactElement {
        const label = this.getLabel();
        return (
            <span
                className={`${CHIP_CLASS} ${MENTION_CHIP_CLASS}`}
                data-mention-kind={this.getKind()}
                data-mention-id={this.getId()}
                title={label}
            >
                {label}
            </span>
        );
    }

    exportJSON(): SerializedMentionChipNode {
        return {
            type: 'mention-chip',
            version: 1,
            kind: this.getKind(),
            id: this.getId(),
            label: this.getLabel(),
        };
    }

    static importJSON(json: SerializedLexicalNode & { kind?: unknown; id?: unknown; label?: unknown }): MentionChipNode {
        const kind: RefType = typeof json.kind === 'string' && isRefType(json.kind) ? json.kind : 'task';
        const id = typeof json.id === 'string' ? json.id : '';
        const label = typeof json.label === 'string' ? json.label : id;
        return new MentionChipNode(kind, id, label);
    }
}

/** 建一个提及 chip（不带尾空格） */
export function $createMentionChipNode(kind: RefType, id: string, label: string): MentionChipNode {
    return new MentionChipNode(kind, id, label);
}

/** 输入框对外暴露的编程接口（斜杠补全 / `+` 菜单 / 发送后清空都走它） */
export interface ComposerEditorHandle {
    /** 插一个技能标签（整块，退格一次删掉）+ 尾空格；replaceTail = 先删掉末尾正在敲的 `/…` 查询长度 */
    insertSkill: (name: string, replaceTail: number) => void;
    /** 插一个提及 chip（`[显示](mention:<type>:<id>)`，整块）+ 尾空格；replaceTail = 先删掉末尾正在敲的 `@…` 查询长度 */
    insertMention: (kind: RefType, id: string, label: string, replaceTail: number) => void;
    /** 插纯文本（不是 chip 的命令；replaceTail = 先删掉末尾正在敲的 `/…` 查询长度） */
    insertText: (text: string, replaceTail: number) => void;
    /** 清空文档（命令选完后要把「敲 `/…` 的那串查询」抹掉，否则会剩下 `/` + chip 两块） */
    clear: () => void;
    focus: () => void;
    /** 现在文档里的文字（序列化口径 = 服务端收到的那串） */
    text: () => string;
}

/**
 * 抹掉文档末尾正在敲的 `/…` 查询（replaceTail = 字符数）。
 *
 * 只啃末尾的普通文本节点，碰到 chip 就停 —— 前面写好的正文 / 已插入的标签不动。
 * `/skill:`（chip）与 `/loop:`（纯文本命令）补全都靠它。
 */
function $stripTail(replaceTail: number): void {
    if (replaceTail <= 0) return;
    const root = $getRoot();
    let remaining = replaceTail;
    const nodes = root.getAllTextNodes();
    for (let index = nodes.length - 1; index >= 0 && remaining > 0; index -= 1) {
        const node = nodes[index];
        if (node === undefined) continue;
        // 查询不会跨过已有 chip 往前吃字；碰到 chip 就停，避免把前文啃掉
        if (node instanceof SkillChipNode || node instanceof MentionChipNode) break;
        const text = node.getTextContent();
        const take = Math.min(remaining, text.length);
        if (take <= 0) continue;
        const next = text.slice(0, text.length - take);
        if (next === '') node.remove();
        else node.setTextContent(next);
        remaining -= take;
    }
}

/** 把 handle 填进 ref（Lexical 的 editor 只能在组件内部拿到） */
function HandlePlugin({
    handleRef,
    onReadyApi,
}: {
    handleRef: React.RefObject<ComposerEditorHandle | null>;
    /** 需要 editor 实例做别的事（例如「有没有内容」的即时判断）时用它 */
    onReadyApi?: (text: () => string) => void;
}): null {
    const [editor] = useLexicalComposerContext();
    React.useEffect(() => {
        const readText = (): string => editor.getEditorState().read(() => $getRoot().getTextContent());
        const api: ComposerEditorHandle = {
            insertSkill: (name: string, replaceTail: number) => {
                editor.update(() => {
                    const root = $getRoot();
                    // 只抹掉末尾正在敲的命令查询，前面已经写好的正文 / 已插入的 chip 都保留
                    $stripTail(replaceTail);
                    // 补全总是**追加在末尾**（输入框语义：人接着往下写）
                    root.selectEnd();
                    $insertNodes([$createSkillChipNode(`/skill:${name}`), $createTextNode(' ')]);
                    root.selectEnd();
                });
                editor.focus();
            },
            insertMention: (kind: RefType, id: string, label: string, replaceTail: number) => {
                editor.update(() => {
                    const root = $getRoot();
                    $stripTail(replaceTail);
                    root.selectEnd();
                    $insertNodes([$createMentionChipNode(kind, id, label), $createTextNode(' ')]);
                    root.selectEnd();
                });
                editor.focus();
            },
            insertText: (text: string, replaceTail: number) => {
                editor.update(() => {
                    const root = $getRoot();
                    $stripTail(replaceTail);
                    root.selectEnd();
                    $insertNodes([$createTextNode(text)]);
                    root.selectEnd();
                });
                editor.focus();
            },
            clear: () => {
                editor.update(() => {
                    const root = $getRoot();
                    root.clear();
                    // 空文档要留一个空段落，否则选区无处落地（Lexical 会在输入时自己补，但这里不冒险）
                    root.append($createParagraphNode());
                    root.selectStart();
                });
            },
            focus: () => editor.focus(),
            text: readText,
        };
        handleRef.current = api;
        onReadyApi?.(readText);
        return () => {
            handleRef.current = null;
        };
    }, [editor, handleRef, onReadyApi]);
    return null;
}

/** 外部 value 变了（发送后清空 / 切房间恢复草稿）⇒ 整份替换；自己打字则两边本来就一致 */
function ValueSyncPlugin({ value }: { value: string }): null {
    const [editor] = useLexicalComposerContext();
    React.useEffect(() => {
        const current = editor.getEditorState().read(() => $getRoot().getTextContent());
        if (current === value) return;
        editor.update(() => {
            const root = $getRoot();
            root.clear();
            const paragraph = $createParagraphNode();
            // 恢复草稿时把统一引用记号（`[显示](ref:<type>:<id>)` 与旧写法）重建回 chip（u95）
            const tokens = refTokensOf(value);
            let cursor = 0;
            for (const token of tokens) {
                const chip =
                    token.type === 'skill' && token.id !== undefined
                        ? $createSkillChipNode(`/skill:${token.id}`)
                        : token.id !== undefined &&
                            (token.type === 'task' ||
                                token.type === 'project' ||
                                token.type === 'global' ||
                                token.type === 'requirement' ||
                                token.type === 'batch')
                          ? $createMentionChipNode(token.type, token.id, token.label)
                          : undefined;
                if (chip === undefined) continue;
                if (token.index > cursor) paragraph.append($createTextNode(value.slice(cursor, token.index)));
                paragraph.append(chip);
                cursor = token.index + token.text.length;
            }
            if (cursor < value.length) paragraph.append($createTextNode(value.slice(cursor)));
            root.append(paragraph);
            root.selectEnd();
        });
    }, [editor, value]);
    return null;
}

/**
 * 把原生 keydown 接给外面那个 handler（菜单开合 / Enter 发送 / IME 保护都在 Surface 里）。
 *
 * `onKey` 返回 `true` = 这个键已经被吃掉，**必须原样交给 Lexical**（`dispatchCommand` 就此
 * 提前返回）—— 只调 `event.preventDefault()` 不够：Lexical 的默认快捷键在 `COMMAND_PRIORITY_EDITOR`
 * 上另跑一遍（`$handleKeyDown` → Enter 快捷键 → `KEY_ENTER_COMMAND`），`PlainTextPlugin` 会照样
 * `INSERT_LINE_BREAK_COMMAND` 在光标处插一个换行。
 *
 * 2026-12-21 用户报的 bug 就是它：多行文本**中间**按回车发送时，文本先被插了一个换行、
 * 草稿因此变成另一个值 → 发送成功后 `clearIfMatches` 对不上 → 文本留在输入框里不消失。
 */
export function registerComposerKeyDown(
    editor: LexicalEditor,
    onKey: (event: KeyboardEvent) => boolean,
): () => void {
    return editor.registerCommand(
        KEY_DOWN_COMMAND,
        (event: KeyboardEvent) => onKey(event) === true,
        COMMAND_PRIORITY_HIGH,
    );
}

function KeyDownPlugin({ onKey }: { onKey: (event: KeyboardEvent) => boolean }): null {
    const [editor] = useLexicalComposerContext();
    React.useEffect(() => registerComposerKeyDown(editor, onKey), [editor, onKey]);
    return null;
}

/**
 * 每次文档变化就把文字同步给外层（受控草稿）。
 *
 * onChange 用 ref 存最新的：外层每次渲染都会新建一个内联回调，如果把它放进 useCallback 依赖，
 * 每次渲染都会重跑「初始同步」→ 把外部状态又「改」一次（batch 18 / u58 实测：加号菜单刚点开
 * 就被这个初始同步的 onChange 关掉）。
 *
 * **不做挂载初始同步**（2026-12-26 草稿持久化方案 B）：挂载时输入框是空的，把空串推给外层
 * 会被草稿 store 当成「用户把内容删空了」→ 标脏 → 跳过服务端草稿并在 flush 时把它删掉
 * （用户看到的「刷新页面输入就没了」）。草稿恢复走 ValueSyncPlugin：value 变化 → 程序化改值 →
 * OnChangePlugin 触发；外层的 store 对等值写入是 no-op，不会回来又标脏。
 */
function ChangePlugin({ onChange }: { onChange: (text: string) => void }): React.JSX.Element {
    const latest = React.useRef(onChange);
    /** 上次报给外层的文字：同一段文字不重复报（选区变化 / 等值回灌都不算新输入） */
    const last = React.useRef<string | null>(null);
    // 渲染期不写 ref（React Compiler 规则）：effect 里同步最新回调
    React.useEffect(() => {
        latest.current = onChange;
    }, [onChange]);
    const handle = React.useCallback((state: EditorState) => {
        const text = state.read(() => $getRoot().getTextContent());
        if (text === last.current) return;
        last.current = text;
        latest.current(text);
    }, []);
    return <OnChangePlugin onChange={handle} ignoreSelectionChange />;
}

export interface ComposerEditorProps {
    value: string;
    onChange: (text: string) => void;
    /** 原生 keydown（不是 React 合成事件）：菜单与发送的判定全在外面；返回 true = 这个键已吃掉（Lexical 不再走默认快捷键） */
    onKey: (event: KeyboardEvent) => boolean;
    placeholder: string;
    handleRef: React.RefObject<ComposerEditorHandle | null>;
    className?: string;
    onReadyApi?: (text: () => string) => void;
}

const INITIAL_CONFIG = {
    namespace: 'diy-composer',
    // 只放自定义节点；段落用默认的（PlainTextPlugin 会保证只有一个顶层段落也无妨）
    nodes: [SkillChipNode, MentionChipNode],
    theme: {
        paragraph: 'm-0',
        text: {},
    },
    onError: (error: Error): void => {
        // Lexical 的默认行为是 throw；输入框炸掉不该把整页带走
        console.error('[composer]', error);
    },
};

export function ComposerEditor(props: ComposerEditorProps): React.JSX.Element {
    const { value, onChange, onKey, placeholder, handleRef, className, onReadyApi } = props;
    return (
        <LexicalComposer initialConfig={INITIAL_CONFIG}>
            <div className={`relative flex min-w-0 flex-1 ${className ?? ''}`}>
                <PlainTextPlugin
                    contentEditable={
                        <ContentEditable
                            // 与原来的 Textarea 同一套排版：一行起、最高 160px（max-h-40）、内部滚
                            className="min-w-0 max-h-40 min-h-10 flex-1 overflow-y-auto whitespace-pre-wrap break-words px-2 py-2.5 text-sm outline-none"
                            aria-label={placeholder}
                        />
                    }
                    placeholder={
                        <div className="pointer-events-none absolute inset-0 px-2 py-2.5 text-sm text-muted-foreground">
                            {placeholder}
                        </div>
                    }
                    ErrorBoundary={LexicalErrorBoundary}
                />
            </div>
            <HistoryPlugin />
            <ChangePlugin onChange={onChange} />
            <ValueSyncPlugin value={value} />
            <KeyDownPlugin onKey={onKey} />
            <HandlePlugin handleRef={handleRef} {...(onReadyApi === undefined ? {} : { onReadyApi })} />
        </LexicalComposer>
    );
}
