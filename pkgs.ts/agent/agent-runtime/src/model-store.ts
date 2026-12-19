// model-store.ts —— 模型目录存储的策略注册表（可插拔、可配置）。
//
// 内置策略：file（读已有的 model.yaml / 目录，缺省 = 环境里的 DIY_HOME / DIY_MODEL_CONFIG）/
// static（宿主直接给一组 AgentModelOption，适合内存/测试/别的配置源）。
// 用户可注册自己的模型 store 策略，再用 `modelStoreConfig: { kind, options }` 选它。

import type { AgentModelOption } from '@diy-agent/agent-protocol';

import { modelOptionsOf } from './models';

/** 模型目录存储：给运行时提供可选模型列表（快照 model.options 来自它） */
export interface AgentModelStore {
    list(): readonly AgentModelOption[];
}

export interface AgentModelStoreConfig {
    /** 策略名：file / static / 自定义注册的名字 */
    kind: string;
    options?: Record<string, unknown>;
}

export interface AgentModelStoreStrategy {
    readonly kind: string;
    create(options?: Record<string, unknown>): AgentModelStore;
}

const strategies = new Map<string, AgentModelStoreStrategy>();

function registerBuiltin(strategy: AgentModelStoreStrategy): void {
    strategies.set(strategy.kind, strategy);
}

registerBuiltin({
    kind: 'file',
    create: (options) => {
        const env = options?.['env'];
        const resolvedEnv = env !== null && typeof env === 'object' ? (env as NodeJS.ProcessEnv) : process.env;
        return { list: () => modelOptionsOf(resolvedEnv) };
    },
});
registerBuiltin({
    kind: 'static',
    create: (options) => {
        const list = options?.['options'];
        const optionsList = Array.isArray(list) ? (list as AgentModelOption[]) : [];
        return { list: () => optionsList };
    },
});

/** 注册自定义模型存储策略；返回注销函数 */
export function registerAgentModelStoreStrategy(strategy: AgentModelStoreStrategy): () => void {
    strategies.set(strategy.kind, strategy);
    return () => {
        if (strategies.get(strategy.kind) === strategy) strategies.delete(strategy.kind);
    };
}

export function agentModelStoreStrategyKinds(): string[] {
    return [...strategies.keys()].sort();
}

/** 按配置建一个模型 store */
export function createAgentModelStore(config: AgentModelStoreConfig): AgentModelStore {
    const strategy = strategies.get(config.kind);
    if (strategy === undefined) {
        throw new Error(`未知的模型 store 策略：${config.kind}（可用：${agentModelStoreStrategyKinds().join(' / ')}）`);
    }
    return strategy.create(config.options);
}
