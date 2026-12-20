// chat.tsx —— AgentChat：无皮肤（语义化 DOM）的聊天组件 + 槽位。
//
// 皮肤（@diy-agent/agent-ui-shadcn）用它铺样式；别的 app 也可以只用自己的 CSS 或槽位。
// 按 items 的 type 分发（无槽位时的默认渲染都是语义化 DOM）：
//   chat → 作者 + 文本（```lang 围栏交给 registerFenceRenderer 注册的渲染器，缺省 <pre><code>）
//   reasoning → <details> 折叠的思考
//   tool → <details> 工具卡（入参 / 输出）
//   ask → 无皮肤提问表单（提交走 answerAsk；已回答则显示已答）
//   notice → 一条 notice
// 任一类型都可以被 `slots.<type>` 接管；`slots.item` 是万能覆盖（优先于按类型分发）。

import { useState, type FormEvent, type ReactNode } from 'react';

import type {
    AgentAskAnswer,
    AgentAskRequest,
    AgentAttachmentRef,
    AgentAuthor,
    AgentItem,
    AgentSkillRef,
    AgentStepInfo,
} from '@diy-agent/agent-protocol';

import { AgentComposer } from './composer';
import { getFenceRenderer, splitFences } from './fences';
import { useAgent } from './hooks';
import {
    buildAgentTimeline,
    processSummaryOf,
    type AgentTimelineEntry,
} from './timeline';

export interface AgentChatSlots {
    /** 万能覆盖：接管一条条目的渲染（优先于按类型分发） */
    item?(props: { item: AgentItem }): ReactNode;
    /** chat 条目的外壳（气泡等）：`children` 是正文（已处理围栏/markdown）；不传 = 裸正文 */
    chat?(props: { item: AgentItem; children: ReactNode }): ReactNode;
    /** chat 文本里的非围栏文本（markdown）怎么渲染；缺省纯文本 */
    markdown?(props: { text: string }): ReactNode;
    /** reasoning 条目 */
    reasoning?(props: { item: AgentItem }): ReactNode;
    /** tool 条目 */
    tool?(props: { item: AgentItem }): ReactNode;
    /** ask 条目；`answer` 回答后本地立即标成已回答 */
    ask?(props: { item: AgentItem; answer(answer: AgentAskAnswer): Promise<void> }): ReactNode;
    /** notice 条目 */
    notice?(props: { item: AgentItem }): ReactNode;
    /** error 条目（轮级 / 运行失败） */
    error?(props: { item: AgentItem }): ReactNode;
    /** step 明细条目（执行视图） */
    step?(props: { item: AgentItem }): ReactNode;
    /** 压缩条目（type === 'compact'） */
    compact?(props: { item: AgentItem }): ReactNode;
    /** 输入区（默认：input + 发送 + 运行中时的停止按钮） */
    composer?(props: {
        send(text: string, attachments?: readonly AgentAttachmentRef[]): Promise<void>;
        stop(): Promise<void>;
        running: boolean;
    }): ReactNode;
    /** chat 文本里的 `/skill:<名>` 引用块（匹配到 item.data.skills 才换；缺省纯文本） */
    skillCitation?(props: { skill: AgentSkillRef; label: string }): ReactNode;
    /** 「按轮分组」模式下每条轮次的外壳（`grouping: 'turns'` 时用；缺省包一层 div + 作者名） */
    turn?(props: { entry: AgentTimelineEntry; children: ReactNode }): ReactNode;
    /** 「按轮分组」模式下每条轮次尾部的结算行（统计行/底行）；缺省不画 */
    turnFooter?(props: { entry: AgentTimelineEntry }): ReactNode;
}

export interface AgentChatProps {
    slots?: AgentChatSlots;
    /** 输入框占位符（缺省「说点什么…」） */
    placeholder?: string;
    /** chat 正文前是否带「作者：」前缀（缺省 true；有独立作者栏的皮肤可关掉） */
    showAuthorPrefix?: boolean;
    /**
     * 条目的排布：
     *   · `flat`（缺省）= 逐 item 平铺；
     *   · `turns` = 按轮（`data.turnId` + 作者）分组：同一轮的条目归一条消息，相邻的
     *     思考 / 工具 / 压缩收进过程折叠组，文本正文直接露出。
     */
    grouping?: 'flat' | 'turns';
}

/**
 * 把流式中的文本（text.delta 累积）合一条 streaming chat 条目：和落定的 chat 走同一套渲染
 * （markdown / 围栏 / 按轮分组），末尾带光标；流式期间内容持续增长，不等整段结束。
 * 导出纯函数供测试。
 */
export function displayItemsWithStreaming(
    items: readonly AgentItem[],
    running: boolean,
    streaming: string | undefined,
): readonly AgentItem[] {
    if (!running || streaming === undefined || streaming === '') return items;
    const lastBot = [...items].reverse().find((item) => item.author?.role === 'bot')?.author;
    const author: AgentAuthor = lastBot ?? { id: 'bot', name: 'bot', role: 'bot' };
    const turnId = typeof items.at(-1)?.data?.['turnId'] === 'string' ? (items.at(-1)?.data?.['turnId'] as string) : undefined;
    return [
        ...items,
        {
            id: 'streaming',
            at: Date.now(),
            type: 'chat',
            status: 'streaming',
            author,
            text: streaming,
            ...(turnId === undefined ? {} : { data: { turnId } }),
        },
    ];
}

export function AgentChat(props: AgentChatProps = {}): ReactNode {
    const { items, running, streaming, send, stop, answerAsk } = useAgent();
    const slots = props.slots;
    const displayItems = displayItemsWithStreaming(items, running, streaming);

    return (
        <div className="agent-chat" data-running={running ? 'true' : 'false'}>
            <div className="agent-chat-items" data-grouping={props.grouping ?? 'flat'}>
                {props.grouping === 'turns'
                    ? renderTurns(displayItems, slots, answerAsk, props.showAuthorPrefix !== false)
                    : displayItems.map((item) => (
                          <div
                              key={item.id}
                              className="agent-chat-item"
                              data-role={item.author?.role ?? 'unknown'}
                              data-type={item.type}
                              {...(item.status === 'streaming' ? { 'data-streaming': 'true' } : {})}
                          >
                              {renderItem(item, slots, answerAsk, props.showAuthorPrefix !== false)}
                          </div>
                      ))}
            </div>
            {slots?.composer !== undefined ? (
                slots.composer({ send, stop, running })
            ) : (
                <AgentComposer
                    onSend={send}
                    onStop={stop}
                    running={running}
                    {...(props.placeholder === undefined ? {} : { placeholder: props.placeholder })}
                />
            )}
        </div>
    );
}

function renderItem(
    item: AgentItem,
    slots: AgentChatSlots | undefined,
    answerAsk: (askId: string, answer: AgentAskAnswer) => Promise<void>,
    showAuthorPrefix: boolean,
): ReactNode {
    if (slots?.item !== undefined) return slots.item({ item });
    switch (item.type) {
        case 'chat': {
            const body = <ChatBody item={item} slots={slots} showAuthorPrefix={showAuthorPrefix} />;
            return slots?.chat !== undefined ? slots.chat({ item, children: body }) : body;
        }
        case 'reasoning':
            return slots?.reasoning !== undefined ? slots.reasoning({ item }) : <ReasoningDefault item={item} />;
        case 'tool':
            return slots?.tool !== undefined ? slots.tool({ item }) : <ToolDefault item={item} />;
        case 'ask':
            return slots?.ask !== undefined ? (
                slots.ask({ item, answer: (answer) => answerAskFor(item, answerAsk, answer) })
            ) : (
                <AskDefault item={item} onAnswer={(answer) => answerAskFor(item, answerAsk, answer)} />
            );
        case 'notice':
            return slots?.notice !== undefined ? slots.notice({ item }) : <NoticeDefault item={item} />;
        case 'error':
            return slots?.error !== undefined ? slots.error({ item }) : <ErrorDefault item={item} />;
        case 'step':
            return slots?.step !== undefined ? slots.step({ item }) : <StepDefault item={item} />;
        case 'compact':
            return slots?.compact !== undefined ? slots.compact({ item }) : <CompactDefault item={item} />;
        default:
            return null;
    }
}

/** 按轮分组渲染（`grouping: 'turns'`）：同一轮一条消息，过程收进过程折叠组，文本直接露出 */
function renderTurns(
    items: readonly AgentItem[],
    slots: AgentChatSlots | undefined,
    answerAsk: (askId: string, answer: AgentAskAnswer) => Promise<void>,
    showAuthorPrefix: boolean,
): ReactNode {
    const entries = buildAgentTimeline(items);
    return entries.map((entry) => {
        const footer = slots?.turnFooter !== undefined ? slots.turnFooter({ entry }) : null;
        const children = entry.blocks.map((block, index) => {
            const key = `${entry.key}:${String(index)}`;
            if (block.kind === 'process') {
                return (
                    <details key={key} className="agent-process-group" data-process-runs={block.runs.length}>
                        <summary>{processSummaryOf(block.runs)}</summary>
                        {block.runs.map((run) => (
                            <div key={run.item.id} className="agent-process-item" data-run-kind={run.kind}>
                                {renderItem(run.item, slots, answerAsk, false)}
                            </div>
                        ))}
                    </details>
                );
            }
            if (block.kind === 'text' && entry.role === 'assistant') {
                return (
                    <div key={key} className="agent-turn-text">
                        <ChatBody item={block.item} slots={slots} showAuthorPrefix={false} />
                    </div>
                );
            }
            return (
                <div key={key} className="agent-turn-block" data-block-kind={block.kind}>
                    {renderItem(block.item, slots, answerAsk, showAuthorPrefix)}
                </div>
            );
        });
        if (footer !== null && footer !== undefined && footer !== false) {
            children.push(
                <div key={`${entry.key}:footer`} className="agent-turn-footer">
                    {footer}
                </div>,
            );
        }
        return (
            <div
                key={entry.key}
                className="agent-chat-item agent-chat-turn"
                data-role={entry.role}
                data-turn-id={entry.turnId}
            >
                {slots?.turn !== undefined ? (
                    slots.turn({ entry, children })
                ) : (
                    <>
                        {entry.role === 'assistant' && entry.author !== undefined ? (
                            <div className="agent-turn-author">{entry.author.name}</div>
                        ) : null}
                        {children}
                    </>
                )}
            </div>
        );
    });
}

function answerAskFor(
    item: AgentItem,
    answerAsk: (askId: string, answer: AgentAskAnswer) => Promise<void>,
    answer: AgentAskAnswer,
): Promise<void> {
    const ask = item.data?.['ask'] as AgentAskRequest | undefined;
    if (ask === undefined) return Promise.resolve();
    return answerAsk(ask.id, answer);
}

/** chat 条目：作者 + 文本（``` 围栏交给注册的渲染器 / 缺省 pre code；非围栏文本交给 slots.markdown） */
/** 流式光标：流式条目末尾那颗闪烁块（CSS 在 agent-ui-shadcn/styles.css；无皮肤时也有字面块） */
function StreamingCursor(): ReactNode {
    return (
        <span className="agent-streaming-cursor" data-cursor="true" aria-hidden="true">
            ▍
        </span>
    );
}

function ChatBody({
    item,
    slots,
    showAuthorPrefix,
}: {
    item: AgentItem;
    slots: AgentChatSlots | undefined;
    showAuthorPrefix: boolean;
}): ReactNode {
    const text = item.text ?? '';
    const author = item.author?.name ?? '';
    const prefix = showAuthorPrefix ? `${author}：` : null;
    const blocks = splitFences(text);
    const single = blocks.length === 0 ? text : blocks.length === 1 && blocks[0]!.kind === 'text' ? blocks[0]!.text : undefined;
    const skills = (item.data?.['skills'] as readonly AgentSkillRef[] | undefined) ?? [];
    const cursor = item.status === 'streaming' ? <StreamingCursor /> : null;
    if (single !== undefined) {
        return (
            <span>
                {prefix}
                <ChatText text={single} skills={skills} slots={slots} />
                {cursor}
            </span>
        );
    }
    return (
        <>
            {prefix === null ? null : <span>{prefix}</span>}
            {blocks.map((block, index) =>
                block.kind === 'text' ? (
                    <span key={index}>
                        <ChatText text={block.text} skills={skills} slots={slots} />
                    </span>
                ) : (
                    <FenceBlock key={index} language={block.language} code={block.code} />
                ),
            )}
            {cursor}
        </>
    );
}

/** chat 文本：把 `/skill:<名>`（匹配到 skills）换成引用块，其余交给 slots.markdown */
function ChatText({
    text,
    skills,
    slots,
}: {
    text: string;
    skills: readonly AgentSkillRef[];
    slots: AgentChatSlots | undefined;
}): ReactNode {
    const markdown = (chunk: string): ReactNode =>
        slots?.markdown !== undefined ? slots.markdown({ text: chunk }) : chunk;
    if (skills.length === 0) return markdown(text);
    const byName = new Map(skills.map((skill) => [skill.name, skill]));
    const parts: ReactNode[] = [];
    let last = 0;
    let index = 0;
    for (const match of text.matchAll(/\/skill:([A-Za-z0-9_.-]+)/g)) {
        const skill = byName.get(match[1]!);
        if (skill === undefined) continue;
        if (match.index > last) parts.push(<span key={`t${String(index)}`}>{markdown(text.slice(last, match.index))}</span>);
        const label = match[0];
        parts.push(
            <span key={`s${String(index)}`} className="agent-skill-citation" data-skill={skill.name} title={skill.desc}>
                {slots?.skillCitation !== undefined ? slots.skillCitation({ skill, label }) : label}
            </span>,
        );
        last = match.index + label.length;
        index += 1;
    }
    if (last < text.length) parts.push(<span key={`t${String(index)}`}>{markdown(text.slice(last))}</span>);
    return <>{parts}</>;
}

function FenceBlock({ language, code }: { language: string; code: string }): ReactNode {
    const fallback = (
        <pre className="agent-chat-code" data-language={language}>
            <code>{code}</code>
        </pre>
    );
    const renderer = getFenceRenderer(language);
    return renderer !== undefined ? <>{renderer({ code, language, fallback })}</> : fallback;
}

function ReasoningDefault({ item }: { item: AgentItem }): ReactNode {
    const text = item.text ?? '';
    return (
        <details className="agent-reasoning" data-status={item.status ?? 'done'}>
            <summary>思考（{text.length} 字）</summary>
            <pre className="whitespace-pre-wrap">{text}</pre>
        </details>
    );
}

function safeJson(value: unknown): string {
    if (typeof value === 'string') return value;
    if (value === undefined) return '';
    try {
        return JSON.stringify(value, null, 2) ?? '';
    } catch {
        return String(value);
    }
}

function ToolDefault({ item }: { item: AgentItem }): ReactNode {
    const data = item.data ?? {};
    const name = typeof data['name'] === 'string' ? data['name'] : 'tool';
    const status = item.status ?? 'done';
    const hasOutput = status === 'done' || status === 'failed';
    return (
        <details className="agent-tool" data-tool-status={status}>
            <summary>
                {name}（{status}）
            </summary>
            {data['input'] !== undefined ? <pre className="agent-tool-input">{safeJson(data['input'])}</pre> : null}
            {hasOutput && data['output'] !== undefined ? (
                <pre className="agent-tool-output">{safeJson(data['output'])}</pre>
            ) : null}
        </details>
    );
}

function NoticeDefault({ item }: { item: AgentItem }): ReactNode {
    return <div className="agent-notice">{item.text ?? ''}</div>;
}

/** 无皮肤错误展示：role=alert（失败不能无声）；文字取 text / data.message */
function ErrorDefault({ item }: { item: AgentItem }): ReactNode {
    const data = item.data ?? {};
    const text = item.text ?? (typeof data['message'] === 'string' ? data['message'] : '');
    return (
        <div className="agent-error" role="alert" data-error="true">
            {text === '' ? '运行失败' : text}
        </div>
    );
}

/** 无皮肤步骤明细：<details> 摘要（步骤序号 / 模型 / 用量 / 耗时 / 状态）+ JSON 详情 */
function StepDefault({ item }: { item: AgentItem }): ReactNode {
    const info = item.data?.['stepInfo'] as AgentStepInfo | undefined;
    const step = typeof info?.step === 'number' ? String(info.step) : '?';
    const usage = info?.usage;
    const parts = [`步骤 ${step}`];
    if (info?.modelKey !== undefined) parts.push(info.modelKey);
    if (usage !== undefined && (usage.inputTokens !== undefined || usage.outputTokens !== undefined)) {
        parts.push(`输入 ${String(usage.inputTokens ?? '?')} / 输出 ${String(usage.outputTokens ?? '?')} tokens`);
    }
    if (info?.durationMs !== undefined) parts.push(`${String(info.durationMs)}ms`);
    if (info?.status !== undefined) parts.push(info.status);
    return (
        <details className="agent-step" data-status={info?.status ?? 'ok'}>
            <summary>{parts.join(' · ')}</summary>
            <pre className="agent-step-detail">{JSON.stringify(info ?? {}, null, 2)}</pre>
        </details>
    );
}

function CompactDefault({ item }: { item: AgentItem }): ReactNode {
    const data = item.data ?? {};
    const dropped = typeof data['dropped'] === 'number' ? data['dropped'] : undefined;
    return (
        <details className="agent-compact">
            <summary>
                压缩完成{dropped === undefined ? '' : ` · 折叠 ${String(dropped)} 条`}
            </summary>
            <pre>{safeJson(data)}</pre>
            {item.text !== undefined ? <p>{item.text}</p> : null}
        </details>
    );
}

/** 无皮肤提问卡：choice（选项）/ text（输入）/ form（字段）→ 提交（answerAsk） */
function AskDefault({ item, onAnswer }: { item: AgentItem; onAnswer: (answer: AgentAskAnswer) => Promise<void> }): ReactNode {
    const ask = item.data?.['ask'] as AgentAskRequest | undefined;
    const answered = item.data?.['answer'] as AgentAskAnswer | undefined;
    const [values, setValues] = useState<Record<string, string | string[]>>({});
    if (ask === undefined) return <div className="agent-ask">提问数据缺失</div>;
    const disabled = item.status !== 'pending';
    const setValue = (key: string, value: string | string[]): void => {
        setValues((prev) => ({ ...prev, [key]: value }));
    };
    const submit = (event: FormEvent<HTMLFormElement>): void => {
        event.preventDefault();
        if (disabled) return;
        const result: AgentAskAnswer = {};
        for (const question of ask.questions) {
            if (question.kind === 'form') {
                const fields: Record<string, string | number> = {};
                for (const field of question.fields ?? []) {
                    const raw = values[`${question.id}.${field.name}`];
                    const value = typeof raw === 'string' ? raw : '';
                    fields[field.name] = field.type === 'number' && value !== '' ? Number(value) : value;
                }
                result[question.id] = fields;
            } else if (question.kind === 'choice') {
                const raw = values[question.id];
                result[question.id] = question.multiple === true ? (Array.isArray(raw) ? raw : raw === undefined ? [] : [raw]) : typeof raw === 'string' ? raw : '';
            } else {
                const raw = values[question.id];
                result[question.id] = typeof raw === 'string' ? raw : '';
            }
        }
        void onAnswer(result);
    };
    return (
        <form className="agent-ask" data-ask-id={ask.id} onSubmit={submit}>
            {ask.questions.map((question) => {
                const raw = values[question.id];
                return (
                    <fieldset key={question.id} className="agent-ask-question">
                        <legend>{question.question}</legend>
                        {question.kind === 'choice'
                            ? (question.options ?? []).map((option) => {
                                  const checked =
                                      question.multiple === true
                                          ? Array.isArray(raw) && raw.includes(option.value)
                                          : raw === option.value;
                                  return (
                                      <label key={option.value}>
                                          <input
                                              type={question.multiple === true ? 'checkbox' : 'radio'}
                                              name={`${ask.id}-${question.id}`}
                                              value={option.value}
                                              checked={checked}
                                              disabled={disabled}
                                              onChange={() => {
                                                  if (question.multiple === true) {
                                                      const list = Array.isArray(raw) ? [...raw] : [];
                                                      const next = list.includes(option.value)
                                                          ? list.filter((value) => value !== option.value)
                                                          : [...list, option.value];
                                                      setValue(question.id, next);
                                                  } else {
                                                      setValue(question.id, option.value);
                                                  }
                                              }}
                                          />
                                          {option.label}
                                      </label>
                                  );
                              })
                            : null}
                        {question.kind === 'text' ? (
                            <input
                                aria-label={question.question}
                                disabled={disabled}
                                value={typeof raw === 'string' ? raw : ''}
                                onChange={(event) => setValue(question.id, event.target.value)}
                            />
                        ) : null}
                        {question.kind === 'form'
                            ? (question.fields ?? []).map((field) => {
                                  const key = `${question.id}.${field.name}`;
                                  const fieldValue = values[key];
                                  return (
                                      <label key={field.name}>
                                          {field.label}
                                          {field.type === 'textarea' ? (
                                              <textarea
                                                  aria-label={field.label}
                                                  disabled={disabled}
                                                  placeholder={field.placeholder ?? ''}
                                                  value={typeof fieldValue === 'string' ? fieldValue : ''}
                                                  onChange={(event) => setValue(key, event.target.value)}
                                              />
                                          ) : (
                                              <input
                                                  aria-label={field.label}
                                                  type={field.type === 'number' ? 'number' : 'text'}
                                                  disabled={disabled}
                                                  placeholder={field.placeholder ?? ''}
                                                  value={typeof fieldValue === 'string' ? fieldValue : ''}
                                                  onChange={(event) => setValue(key, event.target.value)}
                                              />
                                          )}
                                      </label>
                                  );
                              })
                            : null}
                    </fieldset>
                );
            })}
            {disabled ? (
                <div className="agent-ask-answered">
                    已回答{answered !== undefined ? `：${safeJson(answered)}` : ''}
                </div>
            ) : (
                <button type="submit">提交</button>
            )}
        </form>
    );
}
