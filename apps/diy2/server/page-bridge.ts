// page-bridge.ts —— 服务端「页面桥」：按需向浏览器下发页面命令（取页面快照 / 指路高亮 / 真操作）。
//
// 与页面侧 `usePageBridge`（@diy-agent/agent-ui）配对（长轮询，不依赖 CDP / Playwright）：
//   ① 页面循环 GET poll?caps=…&tabId=…&visible=0|1 → 领一条它能处理的命令 {id, method, params}；
//   ② 服务端 tool 调 snapshot() / guide() / act() → 挂一条命令（有兼容页面试着等就立刻回给它）；
//   ③ 页面执行完 → POST reply {requestId, result}；
//   ④ 服务端把 result resolve 给 tool。页面不在 / 已关 → 超时并说清楚。
//
// 命令与能力（caps，页面在 poll 里自报；没报 = 不领任何命令——旧版页面不会抢它不认识的命令）：
//   · a11y.snapshot ← snapshot —— 页面用 @page-agent/page-controller 取简化 HTML + 可交互编号
//   · page.guide    ← guide    —— 页面用 driver.js 高亮 + 气泡（单步 / 多步 tour）
//   · page.act      ← act      —— 页面用 page-controller 按编号真执行 click / input / select / scroll
//
// 多标签页：页面在 poll 里带 tabId + visible（document.visibilityState）。**只把命令发给前台可见的
// 那个标签页**（最近一次 visible=1 的 poll 的 tabId = 活跃 tab）；后台标签 / 旧版本页面不领命令。
// 批 10 踩过「命令被旧页抢走」的坑（caps 协商 + 活跃 tab 一起兜住）。

import { randomUUID } from 'node:crypto';

export interface PageCommand {
    id: string;
    method: string;
    params: Record<string, unknown>;
}

export interface PageBridgeReply {
    requestId: string;
    result?: unknown;
    error?: string;
}

export interface PageGuideResult {
    found: boolean;
    matched?: string;
    steps?: Array<{ badge: string; found: boolean; matched?: string }>;
}

export type PageActInput =
    | { action: 'click'; index: number }
    | { action: 'input'; index: number; text: string }
    | { action: 'select'; index: number; option: string }
    | { action: 'scroll'; down?: boolean; pages?: number };

export interface PageActResult {
    ok: boolean;
    message?: string;
    error?: string;
}

export interface PageGuideInput {
    /** 单步目标文字 */
    text?: string;
    note?: string;
    /** 多步（长页面）：按顺序 1、2、3… 标多个焦点 */
    steps?: readonly { text: string; note?: string; badge?: string }[];
    /** 多步时从第几步开始（0 起） */
    focus?: number;
}

export interface PagePollOptions {
    /** 标签页 id（页面生成，同一标签页固定）；缺省 = 不做活跃 tab 过滤 */
    tabId?: string;
    /** 该页此刻是否前台可见（document.visibilityState === 'visible'）；缺省 = true */
    visible?: boolean;
}

export interface PageA11yBridge {
    /** 页面长轮询：领一条自己能处理的命令（caps 是页面自报的能力：snapshot / guide / act）或超时（null） */
    poll(timeoutMs: number, caps?: readonly string[], opts?: PagePollOptions): Promise<PageCommand | null>;
    /** 页面回包（result 或 error）；requestId 不认识（已超时 / 重复）返回 false */
    reply(reply: PageBridgeReply): boolean;
    /** 取一次当前页面快照（超时 / 回包不对抛错） */
    snapshot(timeoutMs?: number): Promise<string>;
    /** 让页面把元素滚动 + 高亮 + 气泡提示（单步 text / 多步 steps + focus） */
    guide(input: PageGuideInput, timeoutMs?: number): Promise<PageGuideResult>;
    /** 让页面真执行一个动作（click / input / select 按编号；scroll 按屏） */
    act(input: PageActInput, timeoutMs?: number): Promise<PageActResult>;
}

interface WaitingRequest {
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
}

interface PollWaiter {
    caps: readonly string[];
    tabId: string | undefined;
    visible: boolean;
    settle: (command: PageCommand | null) => void;
}

/** 命令需要的能力名（页面在 poll 的 caps 里自报） */
function capabilityOf(method: string): string {
    if (method === 'a11y.snapshot') return 'snapshot';
    if (method === 'page.guide') return 'guide';
    if (method === 'page.act') return 'act';
    return method;
}

export function createPageA11yBridge(): PageA11yBridge {
    const waiting = new Map<string, WaitingRequest>();
    const polls: PollWaiter[] = [];
    const queued: PageCommand[] = [];
    /** 最近一次前台可见 poll 的 tabId（多标签页只给它发命令） */
    let activeTabId: string | undefined;

    /** 这个等待者此刻能不能领命令：前台可见、并且（没有活跃 tab / 就是活跃 tab / 没带 tabId 的旧页面） */
    const deliverable = (waiter: PollWaiter): boolean => {
        if (!waiter.visible) return false;
        if (activeTabId === undefined || waiter.tabId === undefined) return true;
        return waiter.tabId === activeTabId;
    };

    /** 从排队的命令里取第一条这个 waiter 能处理的 */
    const takeQueuedFor = (waiter: PollWaiter): PageCommand | undefined => {
        const index = queued.findIndex((command) => waiter.caps.includes(capabilityOf(command.method)));
        if (index < 0) return undefined;
        const [command] = queued.splice(index, 1);
        return command;
    };

    const poll = (
        timeoutMs: number,
        caps: readonly string[] = [],
        opts?: PagePollOptions,
    ): Promise<PageCommand | null> => {
        const visible = opts?.visible !== false;
        if (visible && opts?.tabId !== undefined) activeTabId = opts.tabId;
        const waiter: PollWaiter = {
            caps,
            tabId: opts?.tabId,
            visible,
            settle: () => undefined,
        };
        const queuedHit = deliverable(waiter) ? takeQueuedFor(waiter) : undefined;
        if (queuedHit !== undefined) {
            // 刚到的前台页可以领走排队命令，同时把它新登记为活跃页
            return Promise.resolve(queuedHit);
        }
        return new Promise((resolve) => {
            let done = false;
            waiter.settle = (command) => {
                if (done) return;
                done = true;
                clearTimeout(timer);
                const at = polls.indexOf(waiter);
                if (at >= 0) polls.splice(at, 1);
                resolve(command);
            };
            const timer = setTimeout(
                () => {
                    waiter.settle(null);
                },
                Math.max(0, timeoutMs),
            );
            polls.push(waiter);
        });
    };

    const reply = ({ requestId, result, error }: PageBridgeReply): boolean => {
        const entry = waiting.get(requestId);
        if (entry === undefined) return false;
        waiting.delete(requestId);
        if (error !== undefined && error !== '') {
            entry.reject(new Error(`页面处理失败：${error}`, { cause: { code: 'page-bridge/page-error' } }));
            return true;
        }
        entry.resolve(result);
        return true;
    };

    const send = (method: string, params: Record<string, unknown>, timeoutMs: number): Promise<unknown> => {
        const id = randomUUID();
        const command: PageCommand = { id, method, params };
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                waiting.delete(id);
                const index = queued.findIndex((item) => item.id === id);
                if (index >= 0) queued.splice(index, 1);
                reject(
                    new Error('页面没有响应（页面没打开 / 页面桥没连上 / 不在前台）', {
                        cause: { code: 'page-bridge/no-page' },
                    }),
                );
            }, timeoutMs);
            waiting.set(id, {
                resolve: (value) => {
                    clearTimeout(timer);
                    resolve(value);
                },
                reject: (error) => {
                    clearTimeout(timer);
                    reject(error);
                },
            });
            const cap = capabilityOf(method);
            const at = polls.findIndex((waiter) => deliverable(waiter) && waiter.caps.includes(cap));
            if (at >= 0) {
                const [waiter] = polls.splice(at, 1);
                waiter?.settle(command);
            } else {
                queued.push(command);
            }
        });
    };

    const snapshot = async (timeoutMs = 8000): Promise<string> => {
        const result = await send('a11y.snapshot', {}, timeoutMs);
        if (typeof result !== 'string') {
            throw new Error('页面回包缺 snapshot', { cause: { code: 'page-bridge/empty-reply' } });
        }
        return result;
    };

    const guide = async (input: PageGuideInput, timeoutMs = 8000): Promise<PageGuideResult> => {
        const params: Record<string, unknown> = {};
        if (input.text !== undefined) params['text'] = input.text;
        if (input.note !== undefined) params['note'] = input.note;
        if (input.focus !== undefined) params['focus'] = input.focus;
        if (input.steps !== undefined) {
            params['steps'] = input.steps.map((step) => ({
                text: step.text,
                ...(step.note === undefined ? {} : { note: step.note }),
                ...(step.badge === undefined ? {} : { badge: step.badge }),
            }));
        }
        const result = await send('page.guide', params, timeoutMs);
        if (result === null || typeof result !== 'object' || typeof (result as { found?: unknown }).found !== 'boolean') {
            throw new Error('页面回包缺 guide 结果', { cause: { code: 'page-bridge/empty-reply' } });
        }
        const { found, matched, steps } = result as {
            found: boolean;
            matched?: unknown;
            steps?: unknown;
        };
        const stepsOut = Array.isArray(steps)
            ? steps.flatMap((item) => {
                  if (item === null || typeof item !== 'object') return [];
                  const rec = item as { badge?: unknown; found?: unknown; matched?: unknown };
                  if (typeof rec.badge !== 'string' || typeof rec.found !== 'boolean') return [];
                  return [
                      {
                          badge: rec.badge,
                          found: rec.found,
                          ...(typeof rec.matched === 'string' ? { matched: rec.matched } : {}),
                      },
                  ];
              })
            : undefined;
        return {
            found,
            ...(typeof matched === 'string' ? { matched } : {}),
            ...(stepsOut === undefined ? {} : { steps: stepsOut }),
        };
    };

    const act = async (input: PageActInput, timeoutMs = 8000): Promise<PageActResult> => {
        const params: Record<string, unknown> =
            input.action === 'click'
                ? { action: 'click', index: input.index }
                : input.action === 'input'
                  ? { action: 'input', index: input.index, text: input.text }
                  : input.action === 'select'
                    ? { action: 'select', index: input.index, option: input.option }
                    : {
                          action: 'scroll',
                          ...(input.down === undefined ? {} : { down: input.down }),
                          ...(input.pages === undefined ? {} : { pages: input.pages }),
                      };
        const result = await send('page.act', params, timeoutMs);
        if (result === null || typeof result !== 'object' || typeof (result as { ok?: unknown }).ok !== 'boolean') {
            throw new Error('页面回包缺 act 结果', { cause: { code: 'page-bridge/empty-reply' } });
        }
        const { ok, message, error } = result as { ok: boolean; message?: unknown; error?: unknown };
        return {
            ok,
            ...(typeof message === 'string' ? { message } : {}),
            ...(typeof error === 'string' ? { error } : {}),
        };
    };

    return { poll, reply, snapshot, guide, act };
}
