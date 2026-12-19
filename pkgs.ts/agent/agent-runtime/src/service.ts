// service.ts —— 「一个 agent 服务」的统一装配入口（批 18 / u57）。
//
// 为什么有这一层：demo 和主 app（diy2 聊天）要**共用同一条服务 runtime**，差别只剩 tools / 参数配置
// （用户 2026-12-18：「后端也要用同样的服务 runtime，只是可配置不同的 tools 参数」）。
// 以前各 app 自己 createAgentRuntime(...) 再 createAgentRuntimeHandler(...) 拼一遍 —— 两处的
// 装配参数容易漂。这里把「服务 = runtime + HTTP handler（+ 路由前缀）」收成一个入口，两边都调它。
//
// 用法（demo / diy2 各自只传配置；配置结构即 RFC §6 的 createAgentService 最终配置类型）：
//   const { handler } = createAgentService({
//       basePath: '/api/agent',
//       storeConfig, modelStoreConfig, skills, context,
//       agents: { default: createSafeAgent({ bot, tools }) },   // AgentAdapter 或 AgentDefinition 均可
//       tools: ...,                                              // 唯一的差别
//   });

import { createAgentRuntimeHandler } from './handler';
import { createAgentRuntime } from './runtime';
import type { AgentRuntime, AgentRuntimeOptions } from './types';

export interface AgentServiceConfig extends AgentRuntimeOptions {
    /** handler 的路由前缀；缺省 `/api/agent` */
    basePath?: string;
}

export interface AgentService {
    runtime: AgentRuntime;
    /** 框架无关的 WHATWG handler（GET snapshot / POST command NDJSON） */
    handler: (req: Request) => Promise<Response>;
}

/** 装配一个 agent 服务：runtime + handler 一把给出（两边共用同一条入口，配置不同） */
export function createAgentService(config: AgentServiceConfig): AgentService {
    const { basePath, ...runtimeOptions } = config;
    const runtime = createAgentRuntime(runtimeOptions);
    const handler = createAgentRuntimeHandler({
        runtime,
        ...(basePath === undefined ? {} : { basePath }),
    });
    return { runtime, handler };
}
