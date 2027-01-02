// demo 的 web 入口：只依赖 @diy-agent/agent-* 的 api 包（AgentProvider + AgentChatWorkspace +
// chat-view 的 ChatViewSurface：与主 app 同一份聊天渲染）。外加可选的渲染扩展 @diy-agent/a2ui
// （注册 a2ui / mermaid 围栏渲染器）。
//
// 数据适配 = AgentSnapshot/AgentItem --agentSnapshotToTimeline--> TimelineEntry[] + 最小 ChatViewPorts；
// 聊天渲染树（消息 / 过程组 / 输入区）全部来自 @diy-agent/agent-ui-shadcn 的 chat-view。

import './styles.css';

import { useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';

import { A2uiExpressFence, A2uiJsonFence, MermaidFence } from '@diy-agent/a2ui';
import { ChannelClientBinding } from '@diy-agent/rpc';
import { WsTransport, connectWs } from '@diy-agent/rpc/ws/browser';
import { createAguiWsClient } from '@diy-agent/agui-compat';
import { createHttpClient, type AgentClient } from '@diy-agent/agent-client';
import { AgentProvider, registerFenceRenderer, useAgent, useAgentContext } from '@diy-agent/agent-ui';
import {
    AgentChatWorkspace,
    AgentTracePanel,
    BotAvatar as ShadcnBotAvatar,
    ChatViewMarkdown,
    ChatViewProvider,
    ChatViewSurface,
    CompactPanel,
    LiveStatusLine as SharedLiveStatusLine,
    MessageAttachments as ShadcnMessageAttachments,
    ModelConfigChip,
    SkillList,
    agentSnapshotToTimeline,
    useComposerAttachments,
    type ChatViewPorts,
    type ModelSelectOption,
} from '@diy-agent/agent-ui-shadcn';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue, Slider } from '@diy-agent/ui-shadcn';

registerFenceRenderer(['a2ui', 'a2ui-json'], A2uiJsonFence);
registerFenceRenderer('a2ui-express', A2uiExpressFence);
registerFenceRenderer('mermaid', MermaidFence);

/** demo 注册的两个 agent（服务端 DEMO_AGENTS 同名：每个 agent 有自己的会话、上下文与工作目录） */
const DEMO_AGENTS = [
    { id: 'default', name: '演示助手', botId: 'demo-bot', color: '#6366f1' },
    { id: 'reviewer', name: '审阅助手', botId: 'demo-reviewer', color: '#0ea5e9' },
] as const;
/** 两条演示线程（同一 agent 下各是一份独立历史 / contextSession） */
const DEMO_THREADS = [
    { name: 'demo-a', label: '会话 A' },
    { name: 'demo-b', label: '会话 B' },
] as const;

/** demo 的 @ 候选（与主 app 的 mentionCandidates 同形：id / name / color / isOwner） */
const DEMO_MENTIONS = [
    { id: 'demo-bot', name: '演示助手', color: '#6366f1', isOwner: true },
    { id: 'demo-reviewer', name: '审阅助手', color: '#0ea5e9', isOwner: false },
] as const;

/** 运行中状态行：共享组件 + demo 会话状态的 progress 事实（retry 事件 runtime 暂不发） */
type LiveStatusLineProps = React.ComponentProps<NonNullable<ChatViewPorts['LiveStatusLine']>>;
function DemoLiveStatusLine(props: LiveStatusLineProps): React.JSX.Element {
    const { conversation } = useAgentContext();
    const progress = conversation.progress;
    return <SharedLiveStatusLine {...props} {...(progress === undefined ? {} : { progress })} />;
}

/** demo 的最小端口：通用 Markdown（含注册的围栏渲染器）+ 附件 + 头像 + 运行状态行 */
const DEMO_PORTS: ChatViewPorts = {
    LiveStatusLine: DemoLiveStatusLine,
    Markdown: ({ text, onFenceAction }) => (
        <ChatViewMarkdown text={text} {...(onFenceAction === undefined ? {} : { onFenceAction })} />
    ),
    MessageAttachments: ({ refs, read, onOpenImage }) => (
        <ShadcnMessageAttachments
            {...(refs === undefined ? {} : { refs })}
            {...(read === undefined ? {} : { read })}
            {...(onOpenImage === undefined ? {} : { onOpenImage })}
        />
    ),
    BotAvatar: ({ author, size }) => (
        <ShadcnBotAvatar
            {...(author === undefined
                ? {}
                : { author: { id: author.id, name: author.name, color: author.color, role: author.role } })}
            {...(size === undefined ? {} : { size })}
        />
    ),
};

function ChatWorkspace(): React.JSX.Element {
    const { items, running, streaming, liveTurn, contextUsage, compact, model, models, skills, context, state } =
        useAgent();
    const agentContext = useAgentContext();
    const [compacting, setCompacting] = useState(false);
    const [compactError, setCompactError] = useState<string | undefined>(undefined);
    const [keepTurns, setKeepTurns] = useState(2);
    const [ctxTab, setCtxTab] = useState<'recall' | 'summary' | 'reset'>('recall');
    const [mentioned, setMentioned] = useState<readonly string[]>([]);
    const [draftText, setDraftText] = useState('');
    const selectOptions = useMemo<ModelSelectOption[]>(
        () =>
            models.map((option) => ({
                key: option.modelKey,
                providerId: option.provider,
                providerName: option.providerName ?? option.provider,
                account: option.account ?? '',
                modelId: option.model,
                modelName: option.label ?? option.model,
                enabled: true,
                ...(option.contextWindow === undefined ? {} : { contextWindow: option.contextWindow }),
            })),
        [models],
    );
    const currentModelKey = model?.modelKey ?? '';
    const selectedModel = models.find((option) => option.modelKey === currentModelKey) ?? models[0];
    const efforts = selectedModel?.efforts ?? [];
    const onRunCompact = async (): Promise<void> => {
        setCompacting(true);
        setCompactError(undefined);
        try {
            if (ctxTab === 'reset') {
                await compact({ strategy: 'reset' });
            } else {
                await compact({ keepTurns, strategy: ctxTab === 'summary' ? 'summary' : 'recall' });
            }
        } catch (error) {
            // 压缩失败不能变成 unhandled rejection：界面可见地报出来，compacting 照样复位
            setCompactError(error instanceof Error ? error.message : String(error));
        } finally {
            setCompacting(false);
        }
    };

    const currentAgent = DEMO_AGENTS.find((agent) => agent.id === agentContext.agentId) ?? DEMO_AGENTS[0];
    const entries = useMemo(
        () =>
            agentSnapshotToTimeline(
                // streaming 是 text.delta 累积（ephemeral）：流式期间就能画出来 + 光标
                { items, running, ...(streaming === undefined ? {} : { streaming }) },
                {
                    ...liveTurn,
                    author: { id: currentAgent.botId, name: currentAgent.name, color: currentAgent.color, role: 'bot' },
                },
            ),
        [items, running, streaming, liveTurn, currentAgent],
    );
    const upload = useMemo(() => {
        const put = agentContext.client.putAttachment;
        return put === undefined ? undefined : (input: Parameters<typeof put>[0]) => put(input);
    }, [agentContext.client]);
    const attachments = useComposerAttachments({
        ...(upload === undefined ? {} : { putAttachment: upload }),
        resetKey: agentContext.threadId,
    });
    const draft = useMemo(
        () => ({
            text: draftText,
            setText: setDraftText,
            // 与 legacy useDraft 同口径：比较要 trim（发送用的是 trim 后的正文）
            clearIfMatches: (text: string) => {
                setDraftText((prev) => (prev === text || prev.trim() === text ? '' : prev));
            },
        }),
        [draftText],
    );
    const reportMentions = (text: string): void => {
        setMentioned(DEMO_MENTIONS.filter((mention) => text.includes(`@${mention.name}`)).map((m) => m.name));
    };

    const composerExtras = (
        <div className="flex flex-wrap items-center gap-1.5">
            {mentioned.length > 0 ? (
                <span
                    data-mention-indicator
                    className="rounded-full border border-border bg-muted px-2 py-0.5 text-xs text-muted-foreground"
                >
                    发给：{mentioned.join('、')}
                </span>
            ) : null}
            {compactError !== undefined ? (
                <span className="text-xs text-destructive" data-compact-error>
                    压缩失败：{compactError}
                </span>
            ) : null}
            <CompactPanel
                variant="popover"
                side="up"
                rows={
                    contextUsage?.tokens === undefined
                        ? []
                        : [
                              {
                                  key: 'default',
                                  tokens: contextUsage.tokens,
                                  ...(contextUsage.windowTokens === undefined
                                      ? {}
                                      : { windowTokens: contextUsage.windowTokens }),
                              },
                          ]
                }
                tabs={[
                    { id: 'recall', label: '找回记忆' },
                    { id: 'summary', label: '摘要' },
                    { id: 'reset', label: '清零' },
                ]}
                tab={ctxTab}
                onTabChange={(value) =>
                    setCtxTab(value === 'reset' ? 'reset' : value === 'summary' ? 'summary' : 'recall')
                }
                onRun={() => {
                    void onRunCompact();
                }}
                runLabel="运行"
                runDisabled={compacting}
                runTitle={
                    ctxTab !== 'reset'
                        ? '按上面的设置压缩上下文'
                        : '彻底截断上下文：不摘要、不发自查指令、不叫醒 bot；下一轮从零开始'
                }
                busy={compacting}
            >
                {ctxTab !== 'reset' ? (
                    <div className="mt-2 space-y-2 text-xs text-muted-foreground">
                        <div className="flex items-baseline justify-between">
                            <span>
                                保留 <span className="font-medium text-foreground tabular-nums">{keepTurns}</span> 轮
                            </span>
                            <span className="opacity-60">按轮次折叠更早消息</span>
                        </div>
                        <Slider
                            min={0}
                            max={10}
                            step={1}
                            value={keepTurns}
                            onValueChange={(value) => {
                                if (typeof value === 'number') setKeepTurns(value);
                            }}
                            aria-label="压缩时保留最近几轮"
                        />
                    </div>
                ) : null}
            </CompactPanel>
            <ModelConfigChip
                modelValue={currentModelKey}
                modelLabel={selectedModel?.label ?? (currentModelKey || '未配置模型')}
                effort={model?.reasoningEffort ?? ''}
                efforts={efforts}
                options={selectOptions}
                onPickModel={(key) => {
                    void agentContext.setModel({ modelKey: key });
                }}
                onChangeEffort={(effort) => {
                    void agentContext.setModel({ reasoningEffort: effort });
                }}
                effortTitle="demo 机器人"
                effortHint="demo 会话：模型与推理强度按线程保存；「缺省」= 不指定，交给模型/服务商。"
            />
        </div>
    );

    const chat = (
        <ChatViewProvider ports={DEMO_PORTS}>
            <ChatViewSurface
                chatId={agentContext.threadId}
                entries={entries}
                // 空对话提示与输入框 placeholder 各 app 各传（批 12 / u26）：demo 用自己的文案
                emptyPrompt="还没有消息 —— 试试问「现在几点」或让它画个卡片。"
                onStopBot={() => {
                    void agentContext.stop();
                }}
                composer={{
                    running,
                    extras: composerExtras,
                    draft,
                    skills,
                    mentionCandidates: DEMO_MENTIONS,
                    attachments,
                    placeholder: '问点什么…（试试「现在几点」/「echo 你好」/「/skill:demo 介绍一下」/「画个卡片」）',
                    send: (text, refs) => agentContext.send(text, refs),
                    cancel: () => {
                        void agentContext.stop();
                    },
                    reportMentions,
                }}
            />
        </ChatViewProvider>
    );

    return (
        <AgentChatWorkspace
            className="min-h-0 flex-1"
            chat={chat}
            side={[
                { id: 'skills', title: '技能', content: <SkillList skills={skills} /> },
                {
                    id: 'context',
                    title: '结构化上下文',
                    content: (
                        <pre className="max-h-64 overflow-auto rounded-lg border border-border bg-muted/40 p-2 text-xs">
                            {JSON.stringify(
                                {
                                    vars: context?.vars ?? {},
                                    mounts: context?.mounts ?? {},
                                    state: state ?? {},
                                },
                                null,
                                2,
                            )}
                        </pre>
                    ),
                },
                { id: 'trace', title: '执行步骤明细', content: <AgentTracePanel items={items} /> },
            ]}
        />
    );
}

/**
 * `?agui=1`：把 demo 的传输从 HTTP+NDJSON 换成 **AG-UI over WS**（/agui-ws）。
 *
 * 惰性建连（第一次 snapshot 才拨号）：AgentProvider 需要一个立即可用的 AgentClient；
 * 拿到连接后所有调用走 createAguiWsClient（AG-UI/WS），agent-ui 这层代码一行不改。
 */
function createAguiClientLazy(path: string): AgentClient {
    let pending: Promise<AgentClient> | undefined;
    const get = (): Promise<AgentClient> => {
        pending ??= (async () => {
            const ws = await connectWs(path, { timeoutMs: 10_000 });
            const binding = new ChannelClientBinding(new WsTransport(ws));
            return createAguiWsClient({ client: binding });
        })();
        return pending;
    };
    return {
        async snapshot(threadId) {
            return (await get()).snapshot(threadId);
        },
        async post(input, onEvent, signal) {
            return (await get()).post(input, onEvent, signal);
        },
        async cancel(threadId) {
            const ready = await get();
            if (ready.cancel === undefined) return;
            await ready.cancel(threadId);
        },
    };
}

function Demo(): React.JSX.Element {
    /** 传输开关：缺省 HTTP+NDJSON；`?agui=1` 切 AG-UI over WS（见 README） */
    const aguiMode = useMemo(() => new URLSearchParams(window.location.search).get('agui') === '1', []);
    const client = useMemo(
        () => (aguiMode ? createAguiClientLazy('/agui-ws') : createHttpClient({ baseUrl: '/api/agent' })),
        [aguiMode],
    );
    const [agentId, setAgentId] = useState<string>('default');
    const [threadName, setThreadName] = useState<string>('demo-a');
    /** threadId 约定 `<agentId>/<会话名>`：thread 是会话地址，agent 是执行者 */
    const threadId = `${agentId}/${threadName}`;
    return (
        // 固定视口高度 + overflow-hidden：聊天面（MessageScroller / flex-1 消息区）必须有**有界**高度；
        // 以前是 min-h-screen（只给下限）→ 内层 flex-1 失效，MessageScroller 的 spacer 高度反馈循环
        // 把内容区越撑越大（实测发送后 3s 就 6 万 px）→ 历史消息被刷到屏幕外。
        <div className="mx-auto flex h-screen max-w-4xl flex-col gap-3 overflow-hidden p-6">
            <div className="flex flex-wrap items-center justify-between gap-2">
                <h1 className="text-lg font-medium">
                    agent 轻量化组件 demo
                    <span className="ml-2 align-middle text-xs font-normal text-muted-foreground" data-transport>
                        传输：{aguiMode ? 'AG-UI over WS（/agui-ws）' : 'HTTP + NDJSON（/api/agent）'}
                    </span>
                </h1>
                <div className="flex items-center gap-2">
                    <Select
                        items={DEMO_AGENTS.map((agent) => ({ value: agent.id, label: agent.name }))}
                        value={agentId}
                        onValueChange={(next) => setAgentId(String(next))}
                    >
                        <SelectTrigger size="sm" className="w-32" aria-label="选择 agent">
                            <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                            {DEMO_AGENTS.map((agent) => (
                                <SelectItem key={agent.id} value={agent.id}>
                                    {agent.name}
                                </SelectItem>
                            ))}
                        </SelectContent>
                    </Select>
                    <Select
                        items={DEMO_THREADS.map((thread) => ({ value: thread.name, label: thread.label }))}
                        value={threadName}
                        onValueChange={(next) => setThreadName(String(next))}
                    >
                        <SelectTrigger size="sm" className="w-28" aria-label="选择会话">
                            <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                            {DEMO_THREADS.map((thread) => (
                                <SelectItem key={thread.name} value={thread.name}>
                                    {thread.label}
                                </SelectItem>
                            ))}
                        </SelectContent>
                    </Select>
                </div>
            </div>
            <p className="text-sm text-muted-foreground">
                只依赖 @diy-agent/agent-protocol / agent-runtime / agent-client / agent-ui / agent-ui-shadcn（a2ui
                是可选渲染扩展）； 安全模式：store 可配（memory / file）、没有任务域、没有 sqlite。聊天渲染与主 app
                同一份 chat-view（ChatViewSurface）： 流式文本、Markdown / a2ui
                围栏、过程组、执行步骤明细、上下文占用与手动压缩、模型搜索表格与技能； 多 agent / 多会话隔离（右上角切
                agent 与会话，threadId = <span className="font-mono">{threadId}</span>）。
            </p>
            <AgentProvider key={`${agentId}:${threadName}`} client={client} threadId={threadId} agentId={agentId}>
                <ChatWorkspace />
            </AgentProvider>
        </div>
    );
}

createRoot(document.getElementById('root')!).render(<Demo />);
