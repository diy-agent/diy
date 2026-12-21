// trace.tsx —— shadcn 皮肤的执行视图：StepCard（一步模型请求的明细）与 AgentTracePanel（步骤 + 工具列表）。
//
// 数据来自 agent-ui 的 items：step 条目（data.stepInfo = AgentStepInfo）与 tool 条目（data.name/input/output）。

import type { ReactNode } from 'react';

import { ListTree as ListTreeIcon } from 'lucide-react';

import type { AgentItem, AgentStepInfo } from '@diy-agent/agent-protocol';
import { moneyText } from '@diy-agent/chat-core';
import {
    Badge,
    Trace,
    TraceCollapsible,
    TraceCollapsibleContent,
    TraceCollapsibleTrigger,
    TraceIcon,
    TraceLine,
    TraceTitle,
    cn,
} from '@diy-agent/ui-shadcn';

export interface StepCardProps {
    info: AgentStepInfo;
    className?: string;
}

/** 一步模型请求的卡片：序号 / 模型 / 用量 / 耗时 / 收尾原因 / 状态 */
export function StepCard({ info, className }: StepCardProps): ReactNode {
    const usage = info.usage;
    const failed = info.status === 'error';
    return (
        <Trace className={cn('my-1', className)} data-step={info.step}>
            <TraceCollapsible>
                <TraceCollapsibleTrigger>
                    <TraceLine status={failed ? 'error' : undefined} title={`步骤 ${String(info.step)}`}>
                        <TraceIcon>
                            <ListTreeIcon />
                        </TraceIcon>
                        <TraceTitle>步骤 {info.step}</TraceTitle>
                        {info.modelKey !== undefined ? (
                            <span className="shrink-0 text-muted-foreground">{info.modelKey}</span>
                        ) : null}
                        {usage !== undefined ? (
                            <span className="shrink-0 text-muted-foreground">
                                in {usage.inputTokens ?? '?'} / out {usage.outputTokens ?? '?'} tokens
                            </span>
                        ) : null}
                        {info.cost !== undefined ? (
                            <span className="shrink-0 text-muted-foreground">{moneyText(info.cost)}</span>
                        ) : null}
                        {info.durationMs !== undefined ? (
                            <span className="shrink-0 text-muted-foreground">{info.durationMs}ms</span>
                        ) : null}
                        {info.finishReason !== undefined ? (
                            <span className="shrink-0 text-muted-foreground">{info.finishReason}</span>
                        ) : null}
                        <Badge variant={failed ? 'destructive' : 'secondary'}>{failed ? '错误' : 'ok'}</Badge>
                    </TraceLine>
                </TraceCollapsibleTrigger>
                <TraceCollapsibleContent>
                    <pre className="mt-1 overflow-auto rounded bg-muted p-2 font-mono text-xs">
                        {JSON.stringify(info, null, 2)}
                    </pre>
                </TraceCollapsibleContent>
            </TraceCollapsible>
        </Trace>
    );
}

const TOOL_STATUS_LABEL: Record<string, string> = { streaming: '运行中', done: '完成', failed: '失败' };

function toolRow(tool: AgentItem): ReactNode {
    const data = tool.data ?? {};
    const name = typeof data['name'] === 'string' ? data['name'] : 'tool';
    const status = tool.status ?? 'done';
    return (
        <div
            key={tool.id}
            className="flex items-center gap-2 rounded-lg border border-border px-3 py-2 text-xs"
            data-tool-status={status}
        >
            <span className="font-mono">{name}</span>
            <Badge variant={status === 'failed' ? 'destructive' : 'secondary'}>
                {TOOL_STATUS_LABEL[status] ?? status}
            </Badge>
        </div>
    );
}

export interface AgentTracePanelProps {
    /** 传入时间线 items（如 `useAgent().items`）—— 不依赖 Provider，可独立渲染 */
    items: readonly AgentItem[];
    className?: string;
}

/** 执行视图面板：按 seq 顺序列出 step 明细与 tool 调用；没有明细时给一句空态 */
export function AgentTracePanel({ items, className }: AgentTracePanelProps): ReactNode {
    const rows = [...items]
        .filter((item) => item.type === 'step' || item.type === 'tool')
        .sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
    if (rows.length === 0) {
        return <div className={cn('text-xs text-muted-foreground', className)}>还没有执行明细</div>;
    }
    return (
        <section className={cn('agent-trace-panel flex flex-col gap-1.5', className)}>
            {rows.map((item) => {
                if (item.type === 'step') {
                    const info = item.data?.['stepInfo'] as AgentStepInfo | undefined;
                    return info !== undefined ? <StepCard key={item.id} info={info} /> : null;
                }
                return toolRow(item);
            })}
        </section>
    );
}
