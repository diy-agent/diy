// file-store.ts —— 文件存储策略：线程数据按 threadId 落成 JSON 文件（进程退不丢）。
//
// 纯 node:fs，不依赖任何域包；写文件用 tmp + rename（原子写，半截文件不会留在盘上）。

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { AgentItem, AgentSnapshot } from '@diy-agent/agent-protocol';

import type { AgentStore } from './types';

export interface FileStoreOptions {
    /** 存储目录（不存在会自动创建） */
    dir: string;
}

interface ThreadFile {
    threadId: string;
    seq: number;
    items: AgentItem[];
    state?: Record<string, unknown>;
}

function fileNameOf(threadId: string): string {
    return `${encodeURIComponent(threadId)}.json`;
}

export function createFileStore(options: FileStoreOptions): AgentStore {
    const dir = options.dir;
    const pathOf = (threadId: string): string => join(dir, fileNameOf(threadId));

    const readThread = (threadId: string): ThreadFile | undefined => {
        const file = pathOf(threadId);
        if (!existsSync(file)) return undefined;
        const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<ThreadFile>;
        return {
            threadId,
            seq: typeof parsed.seq === 'number' ? parsed.seq : 0,
            items: Array.isArray(parsed.items) ? parsed.items : [],
            ...(parsed.state === undefined ? {} : { state: parsed.state }),
        };
    };
    const writeThread = (thread: ThreadFile): void => {
        mkdirSync(dir, { recursive: true });
        const file = pathOf(thread.threadId);
        const tmp = `${file}.tmp-${String(process.pid)}-${String(Date.now())}`;
        writeFileSync(tmp, JSON.stringify(thread, null, 2), 'utf8');
        renameSync(tmp, file);
    };

    return {
        async load(threadId: string): Promise<AgentSnapshot> {
            const thread = readThread(threadId);
            if (thread === undefined) return { threadId, seq: 0, items: [], running: false };
            return {
                threadId,
                seq: thread.seq,
                items: [...thread.items],
                ...(thread.state === undefined ? {} : { state: { ...thread.state } }),
                running: false,
            };
        },
        async append(threadId: string, items: readonly AgentItem[]): Promise<void> {
            const thread = readThread(threadId) ?? { threadId, seq: 0, items: [] };
            for (const item of items) {
                thread.seq += 1;
                thread.items.push(item.seq === undefined ? { ...item, seq: thread.seq } : { ...item });
            }
            writeThread(thread);
        },
        async saveState(threadId: string, state: Record<string, unknown>): Promise<void> {
            const thread = readThread(threadId) ?? { threadId, seq: 0, items: [] };
            thread.state = { ...(thread.state ?? {}), ...state };
            writeThread(thread);
        },
        async replace(threadId: string, items: readonly AgentItem[]): Promise<void> {
            const thread = readThread(threadId) ?? { threadId, seq: 0, items: [] };
            let seq = thread.seq;
            for (const item of items) seq = Math.max(seq, item.seq ?? 0);
            writeThread({
                threadId,
                seq,
                items: [...items],
                ...(thread.state === undefined ? {} : { state: thread.state }),
            });
        },
        async delete(threadId: string): Promise<void> {
            rmSync(pathOf(threadId), { force: true });
        },
    };
}
