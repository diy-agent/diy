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
import {
    $createParagraphNode,
    $createTextNode,
    $getRoot,
    // 0.54 起 $insertNodes 在 lexical 根上（不在 @lexical/utils 里）
    $insertNodes,
    COMMAND_PRIORITY_HIGH,
    KEY_DOWN_COMMAND,
    TextNode,
    type EditorConfig,
    type EditorState,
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
        dom.setAttribute('title', this.getTextContent());
        dom.setAttribute('data-skill', this.getTextContent());
        return dom;
    }

    exportJSON(): SerializedTextNode {
        return { ...super.exportJSON(), type: 'skill-chip', version: 1 };
    }

    static importJSON(json: SerializedTextNode): SkillChipNode {
        // 历史恢复 / 粘贴回来时按 chip 重建（不是普通文本），否则一次 undo 就丢了「整体删」
        return $createSkillChipNode(json.text);
    }
}

/** 建一个 chip（`/skill:<名>`，不带尾空格 —— 空格是后一个普通文本节点） */
export function $createSkillChipNode(text: string): SkillChipNode {
    return new SkillChipNode(text).setMode('token');
}

/** 任务 chip 的附加类名（排版跟 `.cn-skill-chip` 复用，只换个底色） */
const TASK_CHIP_CLASS = 'cn-task-chip';

/** 从任务 chip 文本（`@23`）里把任务号解回来（hover / 导航都按它查候选表） */
export function taskNumberOfChipText(text: string): number | undefined {
    const matched = /^@(\d+)(?:\s|$)/.exec(text);
    return matched === null ? undefined : Number(matched[1]);
}

/**
 * 一个任务提及，同样作为**原子文本节点**（2026-12-20 用户：`@23` 选中后形成 chip）。
 *
 * 序列化的文本就是 `@23`（消息发出去时模型看到的就是这个，与人在输入框敲的写法一致）。
 * 悬停卡片 / 点击导航由宿主（ChatViewComposer）通过 `[data-task-number]` 代理事件。
 */
export class TaskChipNode extends TextNode {
    static getType(): string {
        return 'task-chip';
    }

    static clone(node: TaskChipNode): TaskChipNode {
        const copy = new TaskChipNode(node.__text, node.__key);
        copy.setMode('token');
        return copy;
    }

    createDOM(config: EditorConfig): HTMLElement {
        const dom = super.createDOM(config);
        dom.classList.add(CHIP_CLASS, TASK_CHIP_CLASS);
        const number = taskNumberOfChipText(this.getTextContent());
        if (number !== undefined) {
            dom.setAttribute('data-task-number', String(number));
            dom.setAttribute('title', `任务 #${number}`);
        }
        return dom;
    }

    exportJSON(): SerializedTextNode {
        return { ...super.exportJSON(), type: 'task-chip', version: 1 };
    }

    static importJSON(json: SerializedTextNode): TaskChipNode {
        return new TaskChipNode(json.text).setMode('token');
    }
}

/** 建一个任务 chip（`@<任务号>`，不带尾空格） */
export function $createTaskChipNode(number: number): TaskChipNode {
    return new TaskChipNode(`@${number}`).setMode('token');
}

/** 输入框对外暴露的编程接口（斜杠补全 / `+` 菜单 / 发送后清空都走它） */
export interface ComposerEditorHandle {
    /** 插一个技能标签（整块，退格一次删掉）+ 尾空格；replaceTail = 先删掉末尾正在敲的 `/…` 查询长度 */
    insertSkill: (name: string, replaceTail?: number) => void;
    /** 插一个任务标签（`@<任务号>`，整块）+ 尾空格；replaceTail = 先删掉末尾正在敲的 `@…` 查询长度 */
    insertTask: (number: number, replaceTail?: number) => void;
    /** 插纯文本（不是 chip 的命令；replaceTail = 先删掉末尾正在敲的 `/…` 查询长度） */
    insertText: (text: string, replaceTail?: number) => void;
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
        if (node instanceof SkillChipNode || node instanceof TaskChipNode) break;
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
            insertSkill: (name: string, replaceTail = 0) => {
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
            insertTask: (number: number, replaceTail = 0) => {
                editor.update(() => {
                    const root = $getRoot();
                    $stripTail(replaceTail);
                    root.selectEnd();
                    $insertNodes([$createTaskChipNode(number), $createTextNode(' ')]);
                    root.selectEnd();
                });
                editor.focus();
            },
            insertText: (text: string, replaceTail = 0) => {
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
            if (value !== '') paragraph.append($createTextNode(value));
            root.append(paragraph);
            root.selectEnd();
        });
    }, [editor, value]);
    return null;
}

/** 全部的按键决策都交给外面那个 handler（菜单开合 / Enter 发送 / IME 保护都在 Surface 里） */
function KeyDownPlugin({ onKey }: { onKey: (event: KeyboardEvent) => void }): null {
    const [editor] = useLexicalComposerContext();
    React.useEffect(
        () =>
            editor.registerCommand(
                KEY_DOWN_COMMAND,
                (event: KeyboardEvent) => {
                    onKey(event);
                    // 永不「吃掉」命令：是否阻止默认行为由 onKey 自己决定（它调 preventDefault）。
                    // 返回 false 的好处是 Lexical 的其它命令（输入法、选区移动）照常工作。
                    return false;
                },
                COMMAND_PRIORITY_HIGH,
            ),
        [editor, onKey],
    );
    return null;
}

/**
 * 每次文档变化就把文字同步给外层（受控草稿）。
 *
 * onChange 用 ref 存最新的：外层每次渲染都会新建一个内联回调，如果把它放进 useCallback 依赖，
 * 每次渲染都会重跑「初始同步」→ 把外部状态又「改」一次（batch 18 / u58 实测：加号菜单刚点开
 * 就被这个初始同步的 onChange 关掉）。初始同步只在编辑器挂载时跑一次。
 */
function ChangePlugin({ onChange }: { onChange: (text: string) => void }): React.JSX.Element {
    const [editor] = useLexicalComposerContext();
    const latest = React.useRef(onChange);
    // 渲染期不写 ref（React Compiler 规则）：effect 里同步最新回调
    React.useEffect(() => {
        latest.current = onChange;
    }, [onChange]);
    const handle = React.useCallback((state: EditorState) => {
        latest.current(state.read(() => $getRoot().getTextContent()));
    }, []);
    // 初始也要同步一次（草案从 store 恢复时，第一次挂载不会触发 onChange）
    React.useEffect(() => {
        handle(editor.getEditorState());
    }, [editor, handle]);
    return <OnChangePlugin onChange={handle} ignoreSelectionChange />;
}

export interface ComposerEditorProps {
    value: string;
    onChange: (text: string) => void;
    /** 原生 keydown（不是 React 合成事件）：菜单与发送的判定全在外面 */
    onKey: (event: KeyboardEvent) => void;
    placeholder: string;
    handleRef: React.RefObject<ComposerEditorHandle | null>;
    className?: string;
    onReadyApi?: (text: () => string) => void;
}

const INITIAL_CONFIG = {
    namespace: 'diy-composer',
    // 只放自定义节点；段落用默认的（PlainTextPlugin 会保证只有一个顶层段落也无妨）
    nodes: [SkillChipNode, TaskChipNode],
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
