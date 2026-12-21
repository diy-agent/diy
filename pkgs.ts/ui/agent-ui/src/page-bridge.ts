// page-bridge.ts —— 页面侧「页面桥」：长轮询领服务端下发的页面命令 → 执行 → 回传结果。
//
// 为什么长轮询而不是 CDP / Playwright：页面本身就是最好的观察点（框架无关、任何浏览器都行），
// 也不要求浏览器开调试端口。协议（服务端 `createPageA11yBridge` 对应实现）：
//   GET  {endpoint}/poll?timeoutMs=…  → 200 {requestId, method, params} / 204（超时空手）
//   POST {endpoint}/reply             ← {requestId, result}（或 {requestId, error}）
// 命令：`a11y.snapshot`（算 aria 树）/ `page.guide`（滚动 + 高亮 + 气泡）。
//
// 用法：在页面顶层组件里 `usePageBridge({ endpoint: '/api/migrate/page' })`（只挂一次）。

import { useEffect } from 'react';

import { snapshotA11yTree } from './a11y-snapshot';
import { runPageAction } from './page-actions';
import { guidePage } from './page-guide';

export interface PageBridgeOptions {
    /** 桥的基路径：`<endpoint>/poll` 与 `<endpoint>/reply` */
    endpoint: string;
    /** 快照取法（缺省 snapshotA11yTree(document.body)；测试可注） */
    snapshot?: () => string;
    /** 长轮询单次等待（毫秒，缺省 10000） */
    pollTimeoutMs?: number;
}

function wait(ms: number): Promise<void> {
    return new Promise((resolve) => {
        setTimeout(resolve, ms);
    });
}

/** 挂上页面桥（在浏览器里循环长轮询）；组件卸载时自动断开 */
export function usePageBridge(options: PageBridgeOptions): void {
    const { endpoint, snapshot, pollTimeoutMs = 10_000 } = options;
    useEffect(() => {
        const base = endpoint.replace(/\/+$/, '');
        const controller = new AbortController();
        let stopped = false;
        // 带「当前位置」头（url/视口/滚动进度/聚焦/视口内可见）—— agent 看得到用户滚到哪了
        const takeSnapshot = snapshot ?? ((): string => snapshotA11yTree(undefined, { withPageState: true }));

        const loop = async (): Promise<void> => {
            while (!stopped) {
                try {
                    // 声明本页面能处理哪些命令（snapshot / guide / act）：服务端只把对应命令发给兼容的页面
                    //（多标签页 / 旧版本页面共存时，旧页面不会抢走它不认识的命令）
                    const response = await fetch(
                        `${base}/poll?timeoutMs=${String(pollTimeoutMs)}&caps=snapshot,guide,act`,
                        {
                            signal: controller.signal,
                            cache: 'no-store',
                        },
                    );
                    if (response.status === 204) continue;
                    if (!response.ok) {
                        await wait(500);
                        continue;
                    }
                    const body = (await response.json()) as {
                        requestId?: unknown;
                        method?: unknown;
                        params?: unknown;
                    };
                    if (typeof body.requestId !== 'string') continue;
                    const requestId = body.requestId;
                    const method = typeof body.method === 'string' ? body.method : 'a11y.snapshot';
                    const params =
                        body.params !== null && typeof body.params === 'object'
                            ? (body.params as Record<string, unknown>)
                            : {};
                    let payload: { requestId: string; result?: unknown; error?: string };
                    try {
                        if (method === 'page.guide') {
                            const text = typeof params['text'] === 'string' ? params['text'] : undefined;
                            const note = typeof params['note'] === 'string' ? params['note'] : undefined;
                            const focus = typeof params['focus'] === 'number' ? params['focus'] : undefined;
                            const rawSteps = Array.isArray(params['steps']) ? params['steps'] : undefined;
                            const steps = rawSteps?.flatMap((item) => {
                                if (item === null || typeof item !== 'object') return [];
                                const rec = item as Record<string, unknown>;
                                const stepText = typeof rec['text'] === 'string' ? rec['text'] : '';
                                if (stepText === '') return [];
                                const stepNote = typeof rec['note'] === 'string' ? rec['note'] : undefined;
                                const stepBadge = typeof rec['badge'] === 'string' ? rec['badge'] : undefined;
                                return [
                                    {
                                        text: stepText,
                                        ...(stepNote === undefined ? {} : { note: stepNote }),
                                        ...(stepBadge === undefined ? {} : { badge: stepBadge }),
                                    },
                                ];
                            });
                            payload = {
                                requestId,
                                result: guidePage({
                                    ...(text === undefined ? {} : { text }),
                                    ...(note === undefined ? {} : { note }),
                                    ...(steps === undefined ? {} : { steps }),
                                    ...(focus === undefined ? {} : { focus }),
                                }),
                            };
                        } else if (method === 'page.act') {
                            const action =
                                params['action'] === 'click' || params['action'] === 'scroll'
                                    ? params['action']
                                    : undefined;
                            const text = typeof params['text'] === 'string' ? params['text'] : undefined;
                            const to = params['to'] === 'top' || params['to'] === 'bottom' ? params['to'] : undefined;
                            if (action === undefined) {
                                payload = { requestId, error: 'page.act 缺 action（click / scroll）' };
                            } else if (action === 'click') {
                                payload = { requestId, result: runPageAction({ action: 'click', text: text ?? '' }) };
                            } else {
                                payload = {
                                    requestId,
                                    result: runPageAction({
                                        action: 'scroll',
                                        ...(text === undefined ? {} : { text }),
                                        ...(to === undefined ? {} : { to }),
                                    }),
                                };
                            }
                        } else if (method === 'a11y.snapshot') {
                            payload = { requestId, result: takeSnapshot() };
                        } else {
                            payload = { requestId, error: `未知页面命令：${method}` };
                        }
                    } catch (error) {
                        payload = { requestId, error: error instanceof Error ? error.message : String(error) };
                    }
                    await fetch(`${base}/reply`, {
                        method: 'POST',
                        headers: { 'content-type': 'application/json' },
                        body: JSON.stringify(payload),
                        signal: controller.signal,
                    });
                } catch {
                    if (stopped || controller.signal.aborted) return;
                    await wait(500);
                }
            }
        };
        void loop();
        return () => {
            stopped = true;
            controller.abort();
        };
    }, [endpoint, snapshot, pollTimeoutMs]);
}
