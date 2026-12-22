// page-bridge.ts —— 页面侧「页面桥」：长轮询领服务端下发的页面命令 → 执行 → 回传结果。
//
// 为什么长轮询而不是 CDP / Playwright：页面本身就是最好的观察点（框架无关、任何浏览器都行），
// 也不要求浏览器开调试端口。协议（服务端 `createPageA11yBridge` 对应实现）：
//   GET  {endpoint}/poll?timeoutMs=…&caps=snapshot,guide,act&tabId=…&visible=0|1
//        → 200 {requestId, method, params} / 204（超时空手）
//   POST {endpoint}/reply             ← {requestId, result}（或 {requestId, error}）
// 命令（批 12 / u25：读 + 做交给 @page-agent/page-controller，指路交给 driver.js）：
//   · `a11y.snapshot` → PageController.getBrowserState() 的文本（url/标题/页面信息/带编号的元素）
//   · `page.act`      → clickElement(index) / inputText / selectOption / scroll
//   · `page.guide`    → driver.js 高亮 + 气泡（guidePage）
//
// 用法：在页面顶层组件里 `usePageBridge({ endpoint: '/api/page' })`（只挂一次）。

import { useEffect, useMemo } from 'react';
import { PageController } from '@page-agent/page-controller';

import { guidePage } from './page-guide';

export interface PageBridgeOptions {
    /** 桥的基路径：`<endpoint>/poll` 与 `<endpoint>/reply` */
    endpoint: string;
    /** 长轮询单次等待（毫秒，缺省 10000） */
    pollTimeoutMs?: number;
    /** 关掉轮询（缺省 true；dev mock 模式没有服务端桥时用） */
    enabled?: boolean;
}

/** 本标签页的桥 id（服务端靠它 + visible 选「前台可见页」领命令） */
function makeTabId(): string {
    return `tab-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function wait(ms: number): Promise<void> {
    return new Promise((resolve) => {
        setTimeout(resolve, ms);
    });
}

/** 悬浮助手自己的 DOM 不参与页面快照（否则 agent 会读到自己的对话内容） */
function assistantRoots(): HTMLElement[] {
    return Array.from(document.querySelectorAll<HTMLElement>('[data-page-assistant-root]'));
}

async function snapshotOf(controller: PageController): Promise<string> {
    const roots = assistantRoots();
    const previous = roots.map((el) => el.style.visibility);
    for (const el of roots) el.style.visibility = 'hidden';
    try {
        const state = await controller.getBrowserState();
        return [state.header, state.content, state.footer].filter((line) => line !== '').join('\n');
    } finally {
        roots.forEach((el, index) => {
            el.style.visibility = previous[index] ?? '';
        });
    }
}

interface PageActReply {
    ok: boolean;
    message?: string;
    error?: string;
}

async function actOn(controller: PageController, params: Record<string, unknown>): Promise<PageActReply> {
    try {
        const action = params['action'];
        if (action === 'scroll') {
            const down = params['down'] !== false;
            const rawPages = typeof params['pages'] === 'number' ? params['pages'] : 1;
            const numPages = Math.min(Math.max(rawPages, 0.1), 50);
            const result = await controller.scroll({ down, numPages });
            return result.success
                ? { ok: true, ...(result.message === '' ? {} : { message: result.message }) }
                : { ok: false, error: result.message };
        }
        if (action !== 'click' && action !== 'input' && action !== 'select') {
            return { ok: false, error: `未知动作：${String(action)}` };
        }
        const index = typeof params['index'] === 'number' ? params['index'] : undefined;
        if (index === undefined) {
            return { ok: false, error: `${action} 需要 index（来自 read_page 快照里的 [编号]）` };
        }
        // 先刷新一次树：编号按文档顺序稳定；页面刚加载 / 刚变过时也能操作
        await controller.updateTree();
        const result =
            action === 'click'
                ? await controller.clickElement(index)
                : action === 'input'
                  ? await controller.inputText(index, typeof params['text'] === 'string' ? params['text'] : '')
                  : await controller.selectOption(index, typeof params['option'] === 'string' ? params['option'] : '');
        return result.success
            ? { ok: true, ...(result.message === '' ? {} : { message: result.message }) }
            : { ok: false, error: result.message };
    } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
}

/** 挂上页面桥（在浏览器里循环长轮询）；组件卸载时自动断开 */
export function usePageBridge(options: PageBridgeOptions): void {
    const { endpoint, pollTimeoutMs = 10_000, enabled = true } = options;
    const tabId = useMemo(() => makeTabId(), []);
    useEffect(() => {
        if (!enabled) return undefined;
        const base = endpoint.replace(/\/+$/, '');
        const abort = new AbortController();
        let stopped = false;
        let pageController: PageController | undefined;
        const controller = (): PageController => {
            if (pageController === undefined) pageController = new PageController({});
            return pageController;
        };

        const loop = async (): Promise<void> => {
            while (!stopped) {
                try {
                    // 自报能力 + 标签页身份 + 是否前台可见：服务端只把命令发给前台可见的那个标签页
                    const visible = document.visibilityState === 'visible' ? '1' : '0';
                    const response = await fetch(
                        `${base}/poll?timeoutMs=${String(pollTimeoutMs)}&caps=snapshot,guide,act` +
                            `&tabId=${encodeURIComponent(tabId)}&visible=${visible}`,
                        { signal: abort.signal, cache: 'no-store' },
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
                            payload = { requestId, result: await actOn(controller(), params) };
                        } else if (method === 'a11y.snapshot') {
                            payload = { requestId, result: await snapshotOf(controller()) };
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
                        signal: abort.signal,
                    });
                } catch {
                    if (stopped || abort.signal.aborted) return;
                    await wait(500);
                }
            }
        };
        void loop();
        return () => {
            stopped = true;
            abort.abort();
            pageController?.dispose();
        };
    }, [endpoint, pollTimeoutMs, tabId, enabled]);
}
