// page-bridge.ts —— 服务端「页面可访问性桥」：按需向浏览器要当前页面的可访问性快照。
//
// 与页面侧 `usePageBridge`（@diy-agent/agent-ui）配对（长轮询，不依赖 CDP / Playwright）：
//   ① 页面循环 GET poll → 拿到一个 requestId；
//   ② 服务端 tool 调 snapshot() → 挂一个 requestId（有页面试着等就立刻回给它）；
//   ③ 页面算完 aria 树 → POST reply {requestId, snapshot}；
//   ④ snapshot() 把文本 resolve 给 tool。页面不在 / 已关 → 超时并说清楚。

import { randomUUID } from 'node:crypto';

export interface PageBridgeReply {
    requestId: string;
    snapshot?: string;
    error?: string;
}

export interface PageA11yBridge {
    /** 页面长轮询：等到一个取快照请求（返回 requestId）或超时（null） */
    poll(timeoutMs: number): Promise<string | null>;
    /** 页面回谱；requestId 不认识（已超时 / 重复）返回 false */
    reply(reply: PageBridgeReply): boolean;
    /** 服务端取一次快照（tool 用）：超时抛错 */
    snapshot(timeoutMs?: number): Promise<string>;
}

interface WaitingRequest {
    resolve: (text: string) => void;
    reject: (error: Error) => void;
}

export function createPageA11yBridge(): PageA11yBridge {
    const waiting = new Map<string, WaitingRequest>();
    const polls: Array<(requestId: string | null) => void> = [];
    const queued: string[] = [];

    const poll = (timeoutMs: number): Promise<string | null> => {
        const next = queued.shift();
        if (next !== undefined) return Promise.resolve(next);
        return new Promise((resolve) => {
            let done = false;
            const settle = (value: string | null): void => {
                if (done) return;
                done = true;
                clearTimeout(timer);
                const index = polls.indexOf(settle);
                if (index >= 0) polls.splice(index, 1);
                resolve(value);
            };
            const timer = setTimeout(() => {
                settle(null);
            }, Math.max(0, timeoutMs));
            polls.push(settle);
        });
    };

    const reply = ({ requestId, snapshot, error }: PageBridgeReply): boolean => {
        const entry = waiting.get(requestId);
        if (entry === undefined) return false;
        waiting.delete(requestId);
        if (error !== undefined && error !== '') {
            entry.reject(new Error(`页面算快照失败：${error}`, { cause: { code: 'page-bridge/page-error' } }));
            return true;
        }
        if (snapshot === undefined) {
            entry.reject(new Error('页面回包缺 snapshot', { cause: { code: 'page-bridge/empty-reply' } }));
            return true;
        }
        entry.resolve(snapshot);
        return true;
    };

    const snapshot = (timeoutMs = 8000): Promise<string> => {
        const requestId = randomUUID();
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                waiting.delete(requestId);
                const index = queued.indexOf(requestId);
                if (index >= 0) queued.splice(index, 1);
                reject(
                    new Error('页面没有响应（迁移页没打开 / 页面桥没连上）', {
                        cause: { code: 'page-bridge/no-page' },
                    }),
                );
            }, timeoutMs);
            waiting.set(requestId, {
                resolve: (text) => {
                    clearTimeout(timer);
                    resolve(text);
                },
                reject: (error) => {
                    clearTimeout(timer);
                    reject(error);
                },
            });
            const settle = polls.shift();
            if (settle !== undefined) settle(requestId);
            else queued.push(requestId);
        });
    };

    return { poll, reply, snapshot };
}
