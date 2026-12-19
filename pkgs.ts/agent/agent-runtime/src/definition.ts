// definition.ts —— 声明式 AgentDefinition → AgentAdapter（RFC §3）。
//
// 宿主只写配置（bot 身份 / 工具 / 技能 / workspace / contextSession / note），runtime 把它包成
// adapter 接进现有管线；反向判定看有没有 `run()`（AgentAdapter 即执行器）。
// 每个请求的 AgentRequestContext（auth 产出 → command input）决定 workspace / tools / note 的现算结果。

import type { AgentEvent } from '@diy-agent/agent-protocol';

import { createSafeAgent } from './safe-agent';
import type { AgentAdapter, AgentDefinition, AgentRequestContext, AgentRunInput, Observable } from './types';

/** 缺省请求上下文（无鉴权时）：human 作者固定 human:me（协议尚无服务端 userId，RFC §4.5） */
const DEFAULT_USER = 'human:me';

/** 区分两种注册值：带 `run()` 的是现成 AgentAdapter，其余按声明式 AgentDefinition 处理 */
export function isAgentDefinition(value: AgentDefinition | AgentAdapter): value is AgentDefinition {
    return typeof (value as AgentAdapter).run !== 'function';
}

export function createDefinitionAdapter(def: AgentDefinition): AgentAdapter {
    const bot = {
        id: def.bot.id,
        name: def.bot.name,
        color: def.bot.color ?? '',
        persona: def.bot.persona,
        modelKey: def.bot.modelKey,
    };
    return {
        id: def.id,
        author: {
            id: def.bot.id,
            name: def.bot.name,
            // 与 createSafeAgent 的 author 同口径：undefined / 空串都不带 color
            ...(def.bot.color === undefined || def.bot.color === '' ? {} : { color: def.bot.color }),
            role: 'bot',
        },
        run(input: AgentRunInput): Observable<AgentEvent> {
            // 路由强制对齐：agentId / threadId 以本次执行路由为准（request context 不能把 agent 改掉）；
            // 缺省 userId 只在宿主没给时兜底。
            const routed: AgentRequestContext = {
                userId: DEFAULT_USER,
                ...input.context,
                agentId: def.id,
                threadId: input.threadId,
            };
            const workspace = typeof def.workspace === 'function' ? def.workspace(routed) : def.workspace;
            const ctx: AgentRequestContext =
                workspace === undefined ? routed : { ...routed, workspaceRoot: workspace.root };
            const tools = typeof def.tools === 'function' ? def.tools(ctx) : def.tools;
            const inner = createSafeAgent({
                id: def.id,
                bot,
                ...(tools === undefined ? {} : { tools }),
                ...(def.toolsHint === undefined ? {} : { toolsHint: def.toolsHint }),
                ...(def.skills === undefined ? {} : { skills: def.skills }),
                ...(def.contextSession === undefined ? {} : { contextSession: def.contextSession }),
                ...(def.note === undefined ? {} : { context: () => def.note!(ctx) }),
            });
            return inner.run(input);
        },
    };
}
