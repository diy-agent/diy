// store-strategy.ts —— 线程存储的策略注册表（可插拔、可配置）。
//
// 内置策略：memory（内存，进程退即失）/ file（JSON 文件，持久化）。
// 用户可 `registerAgentStoreStrategy` 注册自己的实现，再用 `storeConfig: { kind, options }` 选它。

import { createFileStore } from './file-store';
import { createMemoryStore } from './memory-store';
import type { AgentStore } from './types';

export interface AgentStoreConfig {
    /** 策略名：memory / file / 自定义注册的名字 */
    kind: string;
    /** 策略选项（如 file: { dir }） */
    options?: Record<string, unknown>;
}

export interface AgentStoreStrategy {
    readonly kind: string;
    create(options?: Record<string, unknown>): AgentStore;
}

const strategies = new Map<string, AgentStoreStrategy>();

function registerBuiltin(strategy: AgentStoreStrategy): void {
    strategies.set(strategy.kind, strategy);
}

registerBuiltin({
    kind: 'memory',
    create: () => createMemoryStore(),
});
registerBuiltin({
    kind: 'file',
    create: (options) => {
        const dir = options?.['dir'];
        if (typeof dir !== 'string' || dir.trim() === '') {
            throw new Error('file store 需要 options.dir（存储目录）');
        }
        return createFileStore({ dir });
    },
});

/** 注册自定义线程存储策略；返回注销函数 */
export function registerAgentStoreStrategy(strategy: AgentStoreStrategy): () => void {
    strategies.set(strategy.kind, strategy);
    return () => {
        if (strategies.get(strategy.kind) === strategy) strategies.delete(strategy.kind);
    };
}

/** 已注册的策略名（报错提示 / 文档用） */
export function agentStoreStrategyKinds(): string[] {
    return [...strategies.keys()].sort();
}

/** 按配置建一个线程 store（缺省 memory） */
export function createAgentStore(config: AgentStoreConfig = { kind: 'memory' }): AgentStore {
    const strategy = strategies.get(config.kind);
    if (strategy === undefined) {
        throw new Error(`未知的 store 策略：${config.kind}（可用：${agentStoreStrategyKinds().join(' / ')}）`);
    }
    return strategy.create(config.options);
}
