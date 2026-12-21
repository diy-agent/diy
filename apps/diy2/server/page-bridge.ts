// page-bridge.ts —— 服务端「页面桥」：按需向浏览器下发页面命令（取可访问性快照 / 指路高亮 / 真操作）。
//
// 与页面侧 `usePageBridge`（@diy-agent/agent-ui）配对（长轮询，不依赖 CDP / Playwright）：
//   ① 页面循环 GET poll?caps=… → 领一条它能处理的命令 {id, method, params}；
//   ② 服务端 tool 调 snapshot() / guide() / act() → 挂一条命令（有兼容页面试着等就立刻回给它）；
//   ③ 页面执行完 → POST reply {requestId, result}；
//   ④ 服务端把 result resolve 给 tool。页面不在 / 已关 → 超时并说清楚。
//
// 命令与能力（caps，页面在 poll 里自报；没报 = 不领任何命令——旧版页面不会抢它不认识的命令）：
//   · a11y.snapshot ← snapshot —— 页面算当前 DOM 的可访问性树文本（snapshotA11yTree）
//   · page.guide    ← guide    —— 页面把目标元素滚到中央 + 高亮 + 悬浮箭头气泡（guidePage）
//   · page.act      ← act      —— 页面真执行 click / scroll（runPageAction）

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
    | { action: 'click'; text: string }
    | { action: 'scroll'; text?: string; to?: 'top' | 'bottom' };

export interface PageActResult {
    ok: boolean;
    matched?: string;
    error?: string;
}

export interface PageGuideInput {
    /** 单步目标文字 */
    text?: string;
    note?: string;
    /** 多步（长页面）：按顺序 1、2、3… 标多个焦点 */
    steps?: readonly { text: string; note?: string; badge?: string }[];
    /** 多步时先滚到第几步（0 起） */
    focus?: number;
}

export interface PageA11yBridge {
    /** 页面长轮询：领一条自己能处理的命令（caps 是页面自报的能力：snapshot / guide / act）或超时（null） */
    poll(timeoutMs: number, caps?: readonly string[]): Promise<PageCommand | null>;
    /** 页面回包（result 或 error）；requestId 不认识（已超时 / 重复）返回 false */
    reply(reply: PageBridgeReply): boolean;
    /** 取一次当前页面可访问性快照（超时 / 回包不对抛错） */
    snapshot(timeoutMs?: number): Promise<string>;
    /** 让页面把元素滚动 + 高亮 + 气泡提示（单步 text / 多步 steps + focus） */
    guide(input: PageGuideInput, timeoutMs?: number): Promise<PageGuideResult>;
    /** 让页面真执行一个动作（click 按文字点击 / scroll 按文字滚到中央或 to=top/bottom） */
    act(input: PageActInput, timeoutMs?: number): Promise<PageActResult>;
}

interface WaitingRequest {
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
}

interface PollWaiter {
    caps: readonly string[];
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

    const poll = (timeoutMs: number, caps: readonly string[] = []): Promise<PageCommand | null> => {
        const index = queued.findIndex((command) => caps.includes(capabilityOf(command.method)));
        if (index >= 0) {
            const [command] = queued.splice(index, 1);
            return Promise.resolve(command ?? null);
        }
        return new Promise((resolve) => {
            let done = false;
            const waiter: PollWaiter = {
                caps,
                settle: (command) => {
                    if (done) return;
                    done = true;
                    clearTimeout(timer);
                    const at = polls.indexOf(waiter);
                    if (at >= 0) polls.splice(at, 1);
                    resolve(command);
                },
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
                    new Error('页面没有响应（迁移页没打开 / 页面桥没连上）', {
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
            const at = polls.findIndex((waiter) => waiter.caps.includes(cap));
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
                ? { action: 'click', text: input.text }
                : {
                      action: 'scroll',
                      ...(input.text === undefined ? {} : { text: input.text }),
                      ...(input.to === undefined ? {} : { to: input.to }),
                  };
        const result = await send('page.act', params, timeoutMs);
        if (result === null || typeof result !== 'object' || typeof (result as { ok?: unknown }).ok !== 'boolean') {
            throw new Error('页面回包缺 act 结果', { cause: { code: 'page-bridge/empty-reply' } });
        }
        const { ok, matched, error } = result as { ok: boolean; matched?: unknown; error?: unknown };
        return {
            ok,
            ...(typeof matched === 'string' ? { matched } : {}),
            ...(typeof error === 'string' ? { error } : {}),
        };
    };

    return { poll, reply, snapshot, guide, act };
}
