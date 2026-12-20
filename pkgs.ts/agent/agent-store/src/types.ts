// types.ts —— @diy-agent/agent-store 的公开接口类型：AgentStore 存储端口。
//
// 端口只依赖 @diy-agent/agent-protocol 的 wire 类型（AgentItem / AgentSnapshot），
// 不认识 runtime / 域 / 工具 —— 只用 memory store 的消费者不必装 agent-runtime 的整棵依赖。

import type { AgentItem, AgentSnapshot } from '@diy-agent/agent-protocol';

/** 存储端口（可选）：不传 = `createMemoryStore()`（进程内、退即失） */
export interface AgentStore {
    load(threadId: string): Promise<AgentSnapshot>;
    append(threadId: string, items: readonly AgentItem[]): Promise<void>;
    saveState?(threadId: string, state: Record<string, unknown>): Promise<void>;
    /** 整列替换该线程的 items（压缩折叠后写回；不实现 = 不支持压缩） */
    replace?(threadId: string, items: readonly AgentItem[]): Promise<void>;
    delete?(threadId: string): Promise<void>;
}
