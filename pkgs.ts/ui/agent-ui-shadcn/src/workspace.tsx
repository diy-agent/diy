// workspace.tsx —— 整页聊天工作区（可配置的公共聊天组件，批 18 / u56）。
//
// 聊天页的**固定拼装**收在这一份里：顶栏 + 消息区（AgentChatShadcn）+ 状态条 + 右侧栏面板。
// 域能力（技能列表、结构化上下文、步骤明细、压缩/模型控件、执行视图…）全部是 props 传入的
// 节点或 `slots` —— 组件本身不认识任何域概念。主 app（entity-chat）与 demo 都挂这一份，
// 只传各自的配置；不再各写一份聊天室再逐项对齐。
//
// 用法（demo）：
//   <AgentChatWorkspace
//       placeholder="说点什么…"
//       skills={skills}
//       composerExtras={<CompactPanel … />}
//       side={[{ id: 'skills', title: '技能', content: <SkillList skills={skills} /> }]}
//   />
//
// 还没接进来的（后续阶段，见 docs/plans/2026-12-18-shared-chat-ui.md）：
//   · 视图维度（对话 / 执行）—— `views` 配置 + 视图 tab；
//   · 域条目渲染（作业卡 / 压缩卡 / 回执 / 费用行…）—— 走 `slots` 插件。

import type { ReactNode } from 'react';

import { cn } from '@diy-agent/ui-shadcn';

import { AgentChatShadcn, type AgentChatShadcnProps } from './agent-chat';

/** 右侧栏的一块面板 */
export interface AgentChatWorkspacePanel {
    /** 面板 id（React key / 测试锚点） */
    id: string;
    /** 面板标题 */
    title: ReactNode;
    /** 面板内容 */
    content: ReactNode;
}

export interface AgentChatWorkspaceProps extends Omit<AgentChatShadcnProps, 'className'> {
    className?: string;
    /** 顶栏（房间名 / 表面切换 / 房间菜单）：不传就不占一行 */
    header?: ReactNode;
    /** 消息区下方的状态条（排队提示 / 房间状态）：不传就不画 */
    status?: ReactNode;
    /** 右侧栏面板（技能 / 上下文 / 步骤明细…）：不传 / 空 = 不画侧栏 */
    side?: readonly AgentChatWorkspacePanel[];
}

/** 整页聊天工作区：一份组件，两边同一套结构（主 app 传域配置，demo 传最小配置） */
export function AgentChatWorkspace(props: AgentChatWorkspaceProps): ReactNode {
    const { className, header, status, side, ...chat } = props;
    const column = (
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            {header !== undefined ? (
                <div className="flex shrink-0 items-center gap-1 border-b px-4 py-1.5" data-workspace-header>
                    {header}
                </div>
            ) : null}
            <AgentChatShadcn {...chat} className="min-h-0 flex-1" />
            {status !== undefined ? (
                <div className="shrink-0 px-4 pb-2" data-workspace-status>
                    {status}
                </div>
            ) : null}
        </div>
    );
    if (side === undefined || side.length === 0) {
        return <div className={cn('flex min-h-0 flex-col', className)}>{column}</div>;
    }
    return (
        <div className={cn('flex min-h-0 gap-3', className)}>
            {column}
            <aside
                className="flex w-72 shrink-0 flex-col gap-3 self-start overflow-auto rounded-lg border border-border p-3"
                data-workspace-side
            >
                {side.map((panel) => (
                    <section key={panel.id} className="flex flex-col gap-1.5">
                        <h2 className="text-xs font-medium text-muted-foreground">{panel.title}</h2>
                        {panel.content}
                    </section>
                ))}
            </aside>
        </div>
    );
}
