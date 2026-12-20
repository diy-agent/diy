// model-store.ts —— 模型目录存储（宿主注入实例）。
//
// 两个工厂：file（读已有的 model.yaml / 目录，缺省 = 环境里的 DIY_HOME / DIY_MODEL_CONFIG）/
// static（宿主直接给一组 AgentModelOption，适合内存/测试/别的配置源）。
// 2026-12-20 起不再有策略注册表 / 配置入口：装配层直接把实例传进 `createAgentRuntime({ modelStore })`。

import type { AgentModelOption } from '@diy-agent/agent-protocol';

import { modelOptionsOf } from './models';

/** 模型目录存储：给运行时提供可选模型列表（快照 model.options 来自它） */
export interface AgentModelStore {
    list(): readonly AgentModelOption[];
}

/** file 模型 store：按环境（缺省 process.env）读 model.yaml 的目录 */
export function createFileModelStore(options?: { env?: NodeJS.ProcessEnv }): AgentModelStore {
    const env = options?.env ?? process.env;
    return { list: () => modelOptionsOf(env) };
}

/** static 模型 store：宿主直接给一组目录（适合内存 / 测试 / 别的配置源） */
export function createStaticModelStore(options: readonly AgentModelOption[]): AgentModelStore {
    return { list: () => options };
}
