// projection.ts —— AgentEvent → Item（UI 只消费 Item）。
//
// 关键约定：
//   · **懒创建** assistant 消息：run.started 不落空消息，否则 UI 会多一个闪烁占位；
//     只有真的出现 text / tool 时才落第一条 Item。
//   · **文本分段**：一次 tool 调用会把「说一段 → 调工具 → 再说一段」切成两段。
//     每段是独立 Item（id = `${messageId}#N`），时间线里才能 text → tool → text 地交错，
//     而不是把所有文本并成一块、永远排在工具前面。

import { sourceOf } from './envelope';
import type { AgentEvent, Author, Item } from './types';
import type { createOutputStore } from './output-store';

let counter = 0;
export const nextId = (prefix: string): string => `${prefix}-${++counter}`;

/**
 * 失败原因进库的上限（**只给非 shell 工具**）：错误里常带整段 stack / 坏 JSON 原文，全存会把条目撑爆。
 * shell（bash / pwsh）的失败跟成功同形（YAML 头 + 正文）：不压平、不截 600，走同一条 result / 外置通道。
 */
const TOOL_ERROR_MAX_CHARS = 600;

/** 压成一行再按码点截断（不切断 emoji / 生僻字；超了标 `…`） */
function clipError(message: string): string {
    const oneLine = message.replace(/\s+/g, ' ').trim();
    const chars = [...oneLine];
    return chars.length <= TOOL_ERROR_MAX_CHARS ? oneLine : `${chars.slice(0, TOOL_ERROR_MAX_CHARS).join('')}…`;
}

/** bash / pwsh 结果头里的一行 `<key>: <n>`（耗时 305 / 退出码 1）—— 界面上卡片那一行要用 */
function bashNumberField(result: unknown, key: 'duration_ms' | 'exit_code'): number | undefined {
    if (typeof result !== 'string' || !result.startsWith('---\n')) return undefined;
    const end = result.indexOf('\n---\n', 4);
    const head = end < 0 ? result.slice(0, 512) : result.slice(4, end);
    const m = new RegExp(`(?:^|\\n)${key}:\\s*(-?[0-9]+)`).exec(head);
    if (m === null) return undefined;
    const n = Number.parseInt(m[1], 10);
    return Number.isFinite(n) ? n : undefined;
}

/**
 * 思考在时间线里**只存开头这几个字**（预览），全文按需去 `/api/reasoning` 取（读 `bot_messages`）。
 *
 * 为什么不存全文（2026-12-13 用户两次强调「历史 thinking/bash 等大文本可以惰性加载，太多了」）：
 * 实测 `bot_messages` 里 36% 的消息带思考、单条常几千字 —— 全量进 `entity_items` 等于每次
 * 拉会话都把几百 KB 的思考一起拖下来；而人 99% 只看那一行「想了想 · 1.2k 字」。
 */
const REASONING_PREVIEW_CHARS = 400;

/**
 * 流式工具输出（u10）在条目里最多留这么多字符（**保留尾部**，前面折叠）。
 *
 * 为什么要有上限：`tail -f` / `yes` 能吐无限长 —— 每块都发给界面就是无限涨的 item，
 * 前端和事件流都扛不住。上限之外的只保留最近一段，并带一行折叠标记。
 */
export const TOOL_STREAM_MAX_CHARS = 64 * 1024;
/** 超过上限时前置的折叠提示（占上限内，不另算） */
const STREAM_FOLD_MARKER = '…（更早输出已折叠）\n';

/** 思考条目的 id：与正文段落同段号，`closeSegment` 靠它一起收口 */
const reasoningIdOf = (messageId: string, segment: number): string => `reason-${messageId}-${String(segment)}`;

/**
 * 从 `cut` 截掉头部时的起点：挪到安全边界（复审建议）。
 *
 * 两个坑：① UTF-16 代理对 —— 切在中间会让 emoji 变成孤代理；
 * ② ANSI 转义序列 —— 切在 `ESC[31m` 中间，剩下的 `31m` 会被当成正文吐到界面上。
 * 最近的一串序列跨越 cut 时往后挪到序列尾；其余情况只防代理对。
 */
function tailFromSafeCut(text: string, cut: number): string {
    let start = Math.max(0, Math.min(text.length, cut));
    const esc = text.lastIndexOf('\u001b', start);
    if (esc !== -1) {
        const end = ansiSeqEnd(text, esc);
        if (end > start) start = end;
    }
    const code = text.charCodeAt(start);
    if (code >= 0xdc00 && code <= 0xdfff) start += 1;
    return text.slice(start);
}

/** 从 `esc` 处的 ESC 开始的一条转义序列的结束位置（其后）；不完整 / 不认识 → -1 */
function ansiSeqEnd(text: string, esc: number): number {
    const next = text[esc + 1];
    if (next === '[') {
        // CSI：参数 0x30–0x3f / 中间字节 0x20–0x2f，终止字节 0x40–0x7e
        let j = esc + 2;
        while (j < text.length) {
            const code = text.charCodeAt(j);
            if ((code >= 0x30 && code <= 0x3f) || (code >= 0x20 && code <= 0x2f)) j += 1;
            else break;
        }
        if (j < text.length && text.charCodeAt(j) >= 0x40 && text.charCodeAt(j) <= 0x7e) return j + 1;
        return -1;
    }
    if (next === ']') {
        // OSC：到 BEL 或 ESC \
        let j = esc + 2;
        while (j < text.length) {
            if (text[j] === '\u0007') return j + 1;
            if (text[j] === '\u001b' && text[j + 1] === '\\') return j + 2;
            j += 1;
        }
        return -1;
    }
    if (next !== undefined && '()*+-./'.includes(next)) return esc + 3 <= text.length ? esc + 3 : -1;
    return esc + 2 <= text.length ? esc + 2 : -1;
}

export class Projector {
    private readonly items = new Map<string, Item>();
    /** `${messageId}#${segment}` → item.id */
    private readonly messageIds = new Map<string, string>();
    private readonly toolIds = new Map<string, string>();
    private seq = 0;
    /** run.started 之后、还没有真实内容之前：先记住，别落空消息 */
    private pending: { messageId: string; turnId: string; at: number } | null = null;
    /** 同一个 messageId 里的第几段文本（每次工具调用后 +1） */
    private segment = 0;

    constructor(
        private readonly author: Author,
        private readonly turn: number,
        /**
         * 带进错误条目的上下文。
         *
         * 为什么必须：模型失败（403 / 无订阅 / 模型不存在）时，history 里只剩一句上游的话，
         * 「用的是哪个模型」只在 `log/app/*.log` 里有 —— 而换模型排查时那正是第一需要的字段
         *（同一条消息可能配 3 层 modelKey）。
         */
        private readonly meta: {
            modelKey?: string;
            /** 工具输出外置用：这个房间的 id（分目录）与投递层同一个阈值 64KB */
            chatId?: string;
            /** 不传 = 一切留在条目里（测试 / 无数据根的宿主） */
            output?: ReturnType<typeof createOutputStore>;
            /** 流式工具输出的上限（字符数）；缺省 `TOOL_STREAM_MAX_CHARS` */
            streamOutputMaxChars: number;
        },
    ) {
        this.streamMaxChars = meta.streamOutputMaxChars;
    }

    private readonly streamMaxChars: number;
    /** 工具输出先到、`tool.started` 还没投影时的缓存（按 toolCallId） */
    private readonly pendingOutput = new Map<string, string>();

    /**
     * 目前没有调用方（UI 读的是落库的那份），留着是给重放/调试用的。
     *
     * **不能按 `seq` 排**：`run.started` 之后 `text.delta` 不再逐个占号（见 `agent.ts`），
     * 同一批产出里的几条会拿到同一个 seq。Map 的插入序就是产出序，直接用它 ——
     * 不要再引入一个“同号时怎么排”的隐含约定。
     */
    all(): Item[] {
        return [...this.items.values()];
    }

    /**
     * 本轮收尾：把**还在 streaming 的条目**全部关掉。
     *
     * 为什么必须有：`run.failed` 只在失败 / 中止时才来。工具跑到一半被打断（用户点
     * 「取消本轮」、流提前收尾），模型把最后一句说完、这一轮是**正常结束**的 ——
     * 那条 tool 条目就没人收尾，状态永远停在 streaming：UI 上工具行一直转圈。
     * 而 streaming 的条目按约定不落库，所以刷新后它又凭空消失，更难查。
     *
     * chat 段按 done 收（已经产出的文字就是最终结果），tool 段按 failed 收（它确实没跑完，
     * 骗成 ok 会让人以为工具执行过）。
     *
     * 文案**不写死原因**：收尾可能是「人按停」也可能是「工具结果没回来」（tool-mismatch）。
     * 说成"被取消"会让 tool-mismatch 那一路骗人 —— 到底为什么停，由 `endItems()` 说。
     */
    finalize(_now: number): Item[] {
        const ops: Item[] = [];
        for (const [id, open] of this.items) {
            if (open.status !== 'streaming') continue;
            const seq = (this.seq += 1);
            const closed: Item =
                open.type === 'tool'
                    ? {
                          ...open,
                          seq,
                          status: 'failed',
                          data: { ...open.data, result: '未跑完（本轮结束，没有结果）', state: 'error' },
                      }
                    : { ...open, seq, status: 'done' };
            this.items.set(id, closed);
            ops.push(closed);
        }
        this.pending = null;
        this.pendingOutput.clear();
        return ops;
    }

    add(item: Item): Item {
        this.items.set(item.id, item);
        this.seq = Math.max(this.seq, item.seq);
        return item;
    }

    /**
     * 工具输出的实时正文（u10）：追加到运行中 tool 条目的 `data.result`，返回更新后的条目。
     *
     * 只有 streaming 的工具条目能追加（完成时 `tool.completed` 会把整个结果换成完整那份）；
     * 找不到条目（`tool.started` 还没投影过来）就先攒着，等 tool.started 时再补。
     * 超过 `streamMaxChars` 保留尾部 + 前置折叠标记（否则无限长输出会把事件流撑爆）。
     */
    appendToolOutput(toolCallId: string, chunk: string): Item | undefined {
        if (chunk === '') return undefined;
        const id = this.toolIds.get(toolCallId);
        if (id === undefined) {
            // 先到的输出同样受上限约束：tool.started 迟迟不来时这里不能无限攒
            const buffered = (this.pendingOutput.get(toolCallId) ?? '') + chunk;
            this.pendingOutput.set(toolCallId, this.capText(buffered));
            return undefined;
        }
        return this.pushToolOutput(id, chunk);
    }

    /** 超上限只留尾部 + 前置折叠标记；上限比标记还小时退化成纯尾部截断（不撑破上限） */
    private capText(text: string): string {
        if (text.length <= this.streamMaxChars) return text;
        const keep = this.streamMaxChars - STREAM_FOLD_MARKER.length;
        if (keep <= 0) return tailFromSafeCut(text, text.length - this.streamMaxChars);
        return STREAM_FOLD_MARKER + tailFromSafeCut(text, text.length - keep);
    }

    private pushToolOutput(id: string, chunk: string): Item | undefined {
        const current = this.items.get(id);
        if (current === undefined || current.type !== 'tool' || current.status !== 'streaming') return undefined;
        const prev = typeof current.data.result === 'string' ? current.data.result : '';
        const next = this.capText(prev + chunk);
        const updated: Item = { ...current, data: { ...current.data, result: next } };
        this.items.set(id, updated);
        return updated;
    }

    /**
     * 首次出现内容时，才把当前段落的 assistant 消息落下来。
     * 工具调用之后 segment 会 +1，于是下一段文本是一条新 Item。
     */
    private ensureMessage(seq: number, now: number): Item | null {
        if (this.pending === null) return null;
        const key = `${this.pending.messageId}#${this.segment}`;
        const existing = this.messageIds.get(key);
        if (existing !== undefined) {
            const current = this.items.get(existing);
            return current ?? null;
        }
        const item: Item = {
            id: this.segment === 0 ? this.pending.messageId : `${this.pending.messageId}#${this.segment}`,
            seq,
            turn: this.turn,
            turnId: this.pending.turnId,
            // 首段用「这一轮开始的时刻」（消息头要显示的就是它），**后续段落必须用 now**：
            // 一轮被插话 / 工具切成多段时，#18 / #19 若都写轮开始时刻，而中间的工具行写的是
            // 真实执行时刻（晚几分钟），时间轴上就出现「22:00 → 22:04 → 22:00」的倒退 ——
            // 用户 2026-11-27 报「消息和消息顺序都乱套了」看的就是这个（DB 实测：同一轮里
            // msg#18 / msg#19 的 at 完全相同且早于夹在中间的那条 tool）。
            at: this.segment === 0 ? (this.pending.at ?? now) : now,
            status: 'streaming',
            author: this.author,
            type: 'chat',
            // bot 自己说的话：房间可见；不叫醒任何人（结论不唤醒别人）
            source: sourceOf(this.author),
            scope: 'public',
            target: { how: 'explicit', recipients: [] },
            data: { text: '' },
        };
        this.items.set(item.id, item);
        this.messageIds.set(key, item.id);
        return item;
    }

    /** 当前段落收尾（工具开始 / 消息完成时调用） */
    /** 收本段：正文（chat）与思考（reasoning）**一起**收，两者属于同一个段 */
    private closeSegment(seq: number): Item[] {
        if (this.pending === null) return [];
        const closed: Item[] = [];
        const ids = [
            this.messageIds.get(`${this.pending.messageId}#${this.segment}`),
            reasoningIdOf(this.pending.messageId, this.segment),
        ];
        for (const id of ids) {
            if (id === undefined) continue;
            const current = this.items.get(id);
            if (current === undefined || current.status !== 'streaming') continue;
            const next: Item = { ...current, seq, status: 'done' };
            this.items.set(id, next);
            closed.push(next);
        }
        return closed;
    }

    apply(event: AgentEvent, now: number): Item[] {
        this.seq = Math.max(this.seq, event.seq);
        const seq = this.seq;

        switch (event.type) {
            case 'run.started': {
                this.pending = { messageId: event.messageId, turnId: event.turnId, at: now };
                this.segment = 0;
                return [];
            }

            case 'text.delta': {
                this.ensureMessage(seq, now);
                const id = this.messageIds.get(`${event.messageId}#${this.segment}`);
                if (id === undefined) return [];
                const current = this.items.get(id);
                if (current === undefined || current.type !== 'chat') return [];
                const chat = current as Extract<Item, { type: 'chat' }>;
                // 必须 spread 旧 data：`attachments` 就在它里面 —— 写死 `{ text }` 会在第一段
                // 流式增量到达时把刚贴的图丢掉（症状：发出去时看得见，一回复就没了）
                const next: Item = { ...chat, seq, data: { ...chat.data, text: chat.data.text + event.delta } };
                this.items.set(id, next);
                return [next];
            }

            case 'reasoning.delta': {
                this.ensureMessage(seq, now);
                if (this.pending === null) return [];
                const id = reasoningIdOf(this.pending.messageId, this.segment);
                const current = this.items.get(id) as Extract<Item, { type: 'reasoning' }> | undefined;
                const chars = (current?.data.chars ?? 0) + event.delta.length;
                // 只存**开头一段**：思考往往比答复还长，历史里全量塞进时间线会太重
                // （2026-12-13 用户：「历史 thinking/bash 等大文本可以惰性加载，太多了」）。
                // 字数单独记 `chars`，UI 显示「想了 1.2k 字」；完整思考仍在会话日志 / 执行页里。
                const text = ((current?.data.text ?? '') + event.delta).slice(0, REASONING_PREVIEW_CHARS);
                const data = { text, chars, ...(chars > REASONING_PREVIEW_CHARS ? { truncated: true } : {}) };
                const next: Item =
                    current === undefined
                        ? {
                              id,
                              seq,
                              turn: this.turn,
                              turnId: this.pending.turnId,
                              at: now,
                              status: 'streaming',
                              author: this.author,
                              type: 'reasoning',
                              // 思考是**过程**：只有发起它的这个 bot 的上下文里有（与 tool 同口径）
                              source: sourceOf(this.author),
                              scope: 'trace',
                              target: { how: 'explicit', recipients: [] },
                              data,
                          }
                        : { ...current, seq, data };
                this.items.set(id, next);
                return [next];
            }

            case 'message.completed': {
                return this.closeSegment(seq);
            }

            case 'tool.started': {
                if (this.toolIds.has(event.toolCallId)) return [];
                // 先把正在写的这段文本与思考收尾，再落工具块
                const ops: Item[] = this.closeSegment(seq);

                const id = `tool-${event.toolCallId}`;
                const item: Item = {
                    id,
                    seq,
                    turn: this.turn,
                    turnId: event.turnId,
                    at: now,
                    status: 'streaming',
                    author: this.author,
                    type: 'tool',
                    // 工具调用是**过程**：只有发起它的这个 bot 的上下文里有，别人读不到
                    source: sourceOf(this.author),
                    scope: 'trace',
                    target: { how: 'explicit', recipients: [] },
                    data: { name: event.name, args: event.args, state: 'running' },
                };
                this.items.set(id, item);
                this.toolIds.set(event.toolCallId, id);
                ops.push(item);
                // 输出先于 tool.started 到达（工具已经开吐了）：现在补上
                const buffered = this.pendingOutput.get(event.toolCallId);
                if (buffered !== undefined) {
                    this.pendingOutput.delete(event.toolCallId);
                    const updated = this.pushToolOutput(id, buffered);
                    if (updated !== undefined) ops.push(updated);
                }

                // 之后的文本属于新的一段
                this.segment += 1;
                return ops;
            }

            case 'tool.completed': {
                this.pendingOutput.delete(event.toolCallId);
                const id = this.toolIds.get(event.toolCallId);
                if (id === undefined) return [];
                const current = this.items.get(id);
                if (current === undefined || current.type !== 'tool') return [];
                const failed = event.error !== undefined;
                // 卡上那行要「cwd: 意图 305ms」：耗时只有落库这一刻拿得到（外置预览到前端会截短）。
                // 只对 shell 认：别的工具的结果里恰好有 `duration_ms:` 不该被当成执行耗时
                const shellRun = event.name === 'bash' || event.name === 'pwsh';
                // shell 的失败文本就是「YAML 头 + 正文」（`event.error`）：与成功同一条 result 通道
                const shellFailure = failed && shellRun;
                const body = shellFailure ? (event.error ?? '') : event.result;
                // 结果正文超阈值 → 落库外，条目只留引用 + 头尾预览（2026-11-28）。
                // 只在原文是**字符串**时外置：结构化结果（图片 / 对象）本来就小，搬走只会更麻烦。
                // shell 失败与成功同形，照样外置（长文本可回取全文）。
                const offloaded =
                    (failed && !shellRun) ||
                    typeof body !== 'string' ||
                    this.meta.output === undefined ||
                    this.meta.chatId === undefined
                        ? undefined
                        : this.meta.output.put(this.meta.chatId, Date.now(), event.toolCallId, body);
                const durationMs = shellRun ? bashNumberField(body, 'duration_ms') : undefined;
                const exitCode = shellRun ? bashNumberField(body, 'exit_code') : undefined;
                const next: Item = {
                    ...current,
                    seq,
                    status: failed ? 'failed' : 'done',
                    data: {
                        name: event.name,
                        args: current.data.args,
                        // 失败的非 shell 工具**不留** result：坏入参解析失败时它本来就是空的，
                        // 留个空壳只会让人以为「跑过了、没输出」；shell 失败与成功同形（见上）
                        ...((failed && !shellRun) || offloaded !== undefined ? {} : { result: body }),
                        ...(offloaded === undefined ? {} : { output: offloaded }),
                        state: failed ? 'error' : 'ok',
                        ...(durationMs === undefined ? {} : { durationMs }),
                        ...(exitCode === undefined ? {} : { exitCode }),
                        // shell 失败不写 error.message（头里已解析成 durationMs / exitCode，正文在 result）；
                        // 其余工具的失败原因仍压成一行短文案
                        ...(failed && !shellRun ? { error: { message: clipError(event.error ?? '') } } : {}),
                        // 工具产出的附件 ref（read_image 看过的图）：只存 ref，UI 据此画出来
                        ...(failed || event.attachments === undefined || event.attachments.length === 0
                            ? {}
                            : { attachments: event.attachments }),
                    },
                };
                this.items.set(id, next);
                return [next];
            }

            case 'run.failed': {
                // 中止/失败时把**所有**还在 streaming 的条目收尾：
                // 之前只关了最后一条 chat，正在跑的工具会永远显示"Running tool: xxx"。
                const ops: Item[] = [];
                for (const [id, open] of this.items) {
                    if (open.status !== 'streaming') continue;
                    const closed: Item =
                        open.type === 'tool'
                            ? { ...open, seq, status: 'failed', data: { ...open.data, state: 'error' } }
                            : { ...open, seq, status: 'failed' };
                    this.items.set(id, closed);
                    ops.push(closed);
                }
                // 带 `stall` 的失败是**看门狗的超时判定**：话由收尾判据说
                //（`end-reason.ts` 的 `stalled` → 一条 notice，带「在等谁 / 空了多久」）。
                // 这里再落一条 error 就是同一件事说两遍，而且把「超时」说成了「出错」。
                if (event.stall !== undefined) {
                    this.pending = null;
                    return ops;
                }
                const err: Item = {
                    id: nextId('err'),
                    seq,
                    turn: this.turn,
                    turnId: event.turnId,
                    at: now,
                    status: 'failed',
                    author: this.author,
                    type: 'error',
                    // 错误收口：人必须看见，但绝不进模型上下文（模型看到自己的报错会开始道歉、自我解释）
                    source: sourceOf(this.author),
                    scope: 'ui',
                    target: { how: 'explicit', recipients: [], reason: '只给界面' },
                    data: {
                        message: event.message,
                        ...(this.meta.modelKey === undefined ? {} : { modelKey: this.meta.modelKey }),
                        // 机器可读的事实原样带给界面（没有也不编：老路径 / 测试里可能没有）
                        ...(event.facts === undefined ? {} : { facts: event.facts }),
                    },
                };
                this.items.set(err.id, err);
                ops.push(err);
                this.pending = null;
                return ops;
            }

            default:
                return [];
        }
    }
}
