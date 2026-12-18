// demo 的 web 入口：只依赖 @diy-agent/agent-* 的 api 包（AgentProvider + AgentChatShadcn +
// CompactPanel + AgentTracePanel），外加可选的渲染扩展 @diy-agent/a2ui（注册 a2ui / mermaid 围栏渲染器）。
//
// 聊天主 view 核心能力演示：流式文本 / Markdown / 围栏 / reasoning / 工具 / ask 卡片 /
// 执行步骤明细（AgentTracePanel）/ 上下文占用与压缩（CompactPanel + useAgent().compact）。

import './styles.css';

import { useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';

import { A2uiExpressFence, A2uiJsonFence, MermaidFence } from '@diy-agent/a2ui';
import { createHttpClient } from '@diy-agent/agent-client';
import { AgentProvider, registerFenceRenderer, useAgent } from '@diy-agent/agent-ui';
import {
    AgentChatShadcn,
    AgentTracePanel,
    CompactPanel,
    EffortButtons,
    ModelSelectButton,
    SkillList,
    type ModelSelectOption,
} from '@diy-agent/agent-ui-shadcn';
import { Slider } from '@diy-agent/ui-shadcn';

registerFenceRenderer(['a2ui', 'a2ui-json'], A2uiJsonFence);
registerFenceRenderer('a2ui-express', A2uiExpressFence);
registerFenceRenderer('mermaid', MermaidFence);

function ChatWorkspace(): React.JSX.Element {
    const { items, contextUsage, compact, model, models, setModel, skills, context, state } = useAgent();
    const [compacting, setCompacting] = useState(false);
    const [keepTurns, setKeepTurns] = useState(2);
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
    const onCompact = async (turns?: number): Promise<void> => {
        setCompacting(true);
        try {
            await compact({ keepTurns: turns ?? keepTurns });
        } finally {
            setCompacting(false);
        }
    };
    return (
        <div className="grid gap-4 md:grid-cols-3">
            <div className="flex min-w-0 flex-col gap-3 md:col-span-2">
                <AgentChatShadcn
                    placeholder="问点什么…（试试「现在几点」/「echo 你好」/「/skill:demo 介绍一下」/「画个卡片」）"
                    composerExtras={
                        <div className="flex flex-wrap items-center gap-1.5">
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
                                onRun={() => {
                                    void onCompact(keepTurns);
                                }}
                                runLabel="压缩上下文"
                                runDisabled={compacting}
                                runTitle={`折叠更早消息，保留最近 ${String(keepTurns)} 轮`}
                                busy={compacting}
                            >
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
                            </CompactPanel>
                            <ModelSelectButton
                                value={currentModelKey}
                                options={selectOptions}
                                emptyText="跟随默认模型"
                                displayName
                                onPick={(key) => {
                                    void setModel({ modelKey: key });
                                }}
                            />
                            <EffortButtons
                                efforts={efforts}
                                {...(model?.reasoningEffort === undefined ? {} : { value: model.reasoningEffort })}
                                onChange={(effort) => {
                                    void setModel({ reasoningEffort: effort });
                                }}
                            />
                        </div>
                    }
                />
            </div>
            <aside className="flex flex-col gap-3 self-start rounded-lg border border-border p-3">
                <h2 className="text-xs font-medium text-muted-foreground">技能</h2>
                <SkillList skills={skills} />
                <h2 className="text-xs font-medium text-muted-foreground">结构化上下文</h2>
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
                <h2 className="text-xs font-medium text-muted-foreground">执行步骤明细</h2>
                <AgentTracePanel items={items} />
            </aside>
        </div>
    );
}

function Demo(): React.JSX.Element {
    const client = useMemo(() => createHttpClient({ baseUrl: '/api/agent' }), []);
    return (
        <div className="mx-auto flex min-h-screen max-w-4xl flex-col gap-3 p-6">
            <h1 className="text-lg font-medium">agent 轻量化组件 demo</h1>
            <p className="text-sm text-muted-foreground">
                只依赖 @diy-agent/agent-protocol / agent-runtime / agent-client / agent-ui / agent-ui-shadcn（a2ui 是可选渲染扩展）；
                安全模式：store 可配（memory / file）、没有任务域、没有 sqlite。可演示：流式文本、Markdown / a2ui 围栏、执行步骤明细、上下文占用与手动压缩、模型搜索表格与技能。
            </p>
            <AgentProvider client={client} threadId="demo">
                <ChatWorkspace />
            </AgentProvider>
        </div>
    );
}

createRoot(document.getElementById('root')!).render(<Demo />);
