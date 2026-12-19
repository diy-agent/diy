// process-group.tsx —— 共享皮肤的「过程折叠组」（批 18 / u59 后的 parity 第一刀）。
//
// 对齐主 app legacy 的 ProcessGroup：Trace 折叠行（ListTree 图标 + 摘要「执行了 N 步 · 思考 N 段」），
// 展开后左侧竖线里逐行是各过程条目（思考行 / 工具行 / 压缩卡，全由 `slots.reasoning/tool/compact` 画）。
// 运行中默认展开（能看到正在做什么），答完自动收起；用户手动点过就以手动为准。

import { ListTree as ListTreeIcon } from 'lucide-react';
import { useState, type ReactNode } from 'react';

import { processSummaryOf, type AgentProcessRun } from '@diy-agent/agent-ui';
import {
    Trace,
    TraceCollapsible,
    TraceCollapsibleContent,
    TraceCollapsibleTrigger,
    TraceIcon,
    TraceLine,
    TraceTitle,
    cn,
} from '@diy-agent/ui-shadcn';

export interface AgentProcessGroupProps {
    runs: readonly AgentProcessRun[];
    children?: ReactNode;
    className?: string;
}

/** 过程组：图标 + 摘要折叠行；展开看事件列表（对齐 legacy ProcessGroup 的形态） */
export function AgentProcessGroup({ runs, children, className }: AgentProcessGroupProps): ReactNode {
    const running = runs.some(
        (run) =>
            run.kind === 'tool' && (run.item.status === 'streaming' || run.item.status === 'pending'),
    );
    const failed = runs.some(
        (run) =>
            run.kind === 'tool' &&
            (run.item.status === 'failed' || run.item.data?.['state'] === 'error'),
    );
    const [userOpen, setUserOpen] = useState<boolean | undefined>(undefined);
    const open = userOpen ?? running;
    return (
        <Trace
            className={cn('agent-process-group my-1', className)}
            data-process-runs={runs.length}
        >
            <TraceCollapsible open={open} onOpenChange={setUserOpen}>
                <TraceCollapsibleTrigger>
                    <TraceLine
                        status={running ? 'running' : failed ? 'error' : undefined}
                        title="执行步骤"
                    >
                        <TraceIcon>
                            <ListTreeIcon />
                        </TraceIcon>
                        <TraceTitle>{processSummaryOf(runs)}</TraceTitle>
                    </TraceLine>
                </TraceCollapsibleTrigger>
                <TraceCollapsibleContent>
                    <div className="mt-1 flex flex-col gap-1 border-l border-border pl-1">{children}</div>
                </TraceCollapsibleContent>
            </TraceCollapsible>
        </Trace>
    );
}
