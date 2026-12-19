// workspace.tsx —— 整页聊天工作区（可配置的公共聊天组件，批 18 / u56）。
//
// 聊天页的**固定拼装**收在这一份里：顶栏 + 视图 tab + 视图内容（缺省 = 消息区 AgentChatShadcn）
// + 状态条 + 右侧栏面板。域能力（技能列表、结构化上下文、步骤明细、执行视图、压缩/模型控件…）
// 全部是 props 传入的节点或 `slots` —— 组件本身不认识任何域概念。主 app（entity-chat）与 demo
// 都挂这一份，只传各自的配置；不再各写一份聊天室再逐项对齐。
//
// 用法（demo）：
//   <AgentChatWorkspace
//       placeholder="说点什么…"
//       skills={skills}
//       composerExtras={<CompactPanel … />}
//       side={[{ id: 'skills', title: '技能', content: <SkillList skills={skills} /> }]}
//   />
//
// 用法（主 app 加「对话 / 执行」两个视图）：
//   <AgentChatWorkspace
//       views={[
//           { id: 'chat', label: '对话' },                                  // content 缺省 = 消息区
//           { id: 'trace', label: '执行', content: <TraceLedger … /> },
//       ]}
//       activeView={view} onViewChange={setView}
//   />
//
// 还没接进来的（后续阶段，见 docs/plans/2026-12-18-shared-chat-ui.md「阶段 1c 差距表」）：
//   · 域条目渲染（作业卡 / 压缩卡 / 回执 / 费用行…）—— 走 `slots` 插件。

import { useState, type ReactNode } from 'react';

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

/** 一个视图（对话 / 执行 / 下一步请求…） */
export interface AgentChatWorkspaceView {
    /** 视图 id（React key / 测试锚点） */
    id: string;
    /** tab 文案 */
    label: ReactNode;
    /** 这一面的内容；缺省 = 消息区（AgentChatShadcn） */
    content?: ReactNode;
    /** 懒渲染版 content（两处都给时 content 优先） */
    render?: () => ReactNode;
}

export interface AgentChatWorkspaceProps extends Omit<AgentChatShadcnProps, 'className'> {
    className?: string;
    /** 消息区（缺省 = AgentChatShadcn；共享面 / demo 可传 chat-view 的 ChatViewSurface） */
    chat?: ReactNode;
    /** 顶栏（房间名 / 表面切换 / 房间菜单）：不传就不占一行 */
    header?: ReactNode;
    /** 消息区下方的状态条（排队提示 / 房间状态）：不传就不画 */
    status?: ReactNode;
    /** 右侧栏面板（技能 / 上下文 / 步骤明细…）：不传 / 空 = 不画侧栏 */
    side?: readonly AgentChatWorkspacePanel[];
    /** 视图维度（对话 / 执行…）：不传 = 只有消息区（现状不变） */
    views?: readonly AgentChatWorkspaceView[];
    /** 当前视图 id（受控）；不传 = 内部状态（默认第一个） */
    activeView?: string;
    /** 视图切换回调（受控时由宿主切；非受控也会被调用，便于埋点/同步地址栏） */
    onViewChange?: (id: string) => void;
}

/** 整页聊天工作区：一份组件，两边同一套结构（主 app 传域配置，demo 传最小配置） */
export function AgentChatWorkspace(props: AgentChatWorkspaceProps): ReactNode {
    const { className, header, status, side, views, activeView, onViewChange, chat: chatSlot, ...chat } = props;
    const [internalView, setInternalView] = useState<string | undefined>(undefined);
    const currentId = activeView ?? internalView ?? views?.[0]?.id;
    const current = views?.find((view) => view.id === currentId);
    const viewContent =
        current === undefined ? undefined : current.content !== undefined ? current.content : current.render?.();

    const column = (
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            {header !== undefined ? (
                <div className="flex shrink-0 items-center gap-1 border-b px-4 py-1.5" data-workspace-header>
                    {header}
                </div>
            ) : null}
            {views !== undefined && views.length > 0 ? (
                <div className="flex shrink-0 items-center gap-1 border-b px-4 py-1" data-workspace-views>
                    {views.map((view) => {
                        const active = view.id === currentId;
                        return (
                            <button
                                key={view.id}
                                type="button"
                                data-view-id={view.id}
                                data-active={active ? 'true' : 'false'}
                                aria-pressed={active}
                                onClick={() => {
                                    if (activeView === undefined) setInternalView(view.id);
                                    onViewChange?.(view.id);
                                }}
                                className={cn(
                                    'rounded px-2 py-0.5 text-xs',
                                    active ? 'bg-muted text-foreground' : 'text-muted-foreground hover:bg-muted/60',
                                )}
                            >
                                {view.label}
                            </button>
                        );
                    })}
                </div>
            ) : null}
            {viewContent !== undefined ? (
                <div className="min-h-0 flex-1 overflow-hidden" data-workspace-view={current?.id}>
                    {viewContent}
                </div>
            ) : chatSlot !== undefined ? (
                // 必须是 flex 容器：chatSlot（ChatViewSurface）自己带 flex-1，放进 block 里 flex-1 失效
                // ⇒ 长历史会把它撑到内容高度、把输入框挤出窗口外（u65）。
                <div className="flex min-h-0 flex-1 flex-col overflow-hidden">{chatSlot}</div>
            ) : (
                <AgentChatShadcn {...chat} className="min-h-0 flex-1" />
            )}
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
