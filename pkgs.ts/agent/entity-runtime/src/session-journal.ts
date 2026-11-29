// session-journal.ts —— 会话的**增量日志**（append-only），补齐「轮末才拍快照」的持久化缺口。
//
// 背景（2026-11-29 实证）：`saveSession` 只在一轮**收尾**时写整份快照。turn 跑到一半
// 进程被杀（重启 / 崩溃），这一轮自己的 assistant / tool 条目全在内存 `pending` 里，
// 磁盘上还是上一轮的快照 —— 模型重启后完全不记得自己刚起过什么。
// 参考 dsh / opencode / diy1(pi) 的共同做法：**每条一产生就追加落盘**，恢复时读回并
// 给未闭合的轮次补「结局未知」的工具结果。
//
// 本文件只负责物理日志（读 / 追加 / 重写检查点），不认识 BotSession：
//   · `checkpoint`  = 整份快照（轮末 / 首次迁移写一条，文件被原子重写）
//   · `turn.start`  = 一轮开始（之后崩溃 = 这一轮没闭合）
//   · `append`      = 本轮新增的条目（用户消息、每步 assistant / tool）
//
// 崩溃语义：
//   · 已追加的完整行全部保留；最后一行写了一半 ⇒ 读时丢弃（下一次写前补换行）
//   · `turn.start` 之后没有 `checkpoint` ⇒ 这一轮未闭合：
//     给「有 tool-call 没有 tool-result」的调用补一条 `error-text` 结果（结局未知，
//     不自动重试），然后写一份修复后的 checkpoint。
//
// 为什么用同步 IO：写点在同一事件循环 tick 内（一次一条），sync append 的代价是一次
// 小文件写；换成异步队列就得自己实现「顺序 / 失败回滚 / 退出前 flush」。参考实现
// （pi 的 `appendFileSync`）也选了同步。entity-runtime 不在 check-sync-io 的扫描面内。

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { localISOString } from '@diy-agent/time';

import type { TranscriptEntry, TokenUsage } from './compaction';

/** 日志里的一行。判别键 = `type`。 */
export type JournalRecord =
    | {
          type: 'checkpoint';
          at: string;
          turn: number;
          collapsed: number;
          logSeq: number;
          usage?: TokenUsage;
          entries: TranscriptEntry[];
      }
    | { type: 'turn.start'; at: string; turn: number; turnId: string }
    | { type: 'tool.start'; at: string; turn: number; toolCallId: string; toolName: string; input: unknown }
    | { type: 'append'; at: string; entries: TranscriptEntry[] };

/** 从日志还原出来的快照（与 `SessionSnapshot` 同形；这里不 import db，避免循环）。 */
export interface JournalSnapshot {
    turn: number;
    collapsed: number;
    entries: TranscriptEntry[];
    usage?: TokenUsage;
    logSeq: number;
}

export interface JournalTurn {
    turn: number;
    turnId: string;
}

/** 会话日志的对外接口（宿主按 roomId+botId 取一个） */
export interface SessionJournal {
    /** 读回快照；没有日志 / 全坏 ⇒ undefined（调用方回退到旧快照或全量回放） */
    load(): JournalSnapshot | undefined;
    /** 一轮开始（先写这条，崩溃后才知道这轮没闭合） */
    begin(turn: JournalTurn): void;
    /** 追加本轮新增的条目 */
    append(entries: readonly TranscriptEntry[]): void;
    /** 工具**执行前**留一笔（崩溃时才知道这次调用发生过、结果未知） */
    toolStart(call: { turn: number; toolCallId: string; toolName: string; input: unknown }): void;
    /** 收尾 / 压缩 / 迁移：用整份快照原子重写日志（同时清掉「未闭合轮」标记） */
    commit(snapshot: JournalSnapshot): void;
}

/** 日志路径：与旧快照同目录、同前缀，后缀换成 `.jsonl` */
export function sessionJournalPath(dataRoot: string, roomId: string, botId: string): string {
    return join(dataRoot, 'sessions', `${safeName(roomId)}__${safeName(botId)}.jsonl`);
}

/** 文件名里只留 `[A-Za-z0-9_.-]`（房间 id / bot id 里的 `:` 等一律归一；与 session-file 同规则） */
function safeName(value: string): string {
    return value.replace(/[^\w.-]+/g, '_');
}

function line(record: JournalRecord): string {
    return `${JSON.stringify(record)}\n`;
}

/** 把 JSONL 解析成记录；坏行 / 未知 type 一律跳过（中间夹一条撕裂行也不拖垮整份日志） */
export function parseJournal(text: string): JournalRecord[] {
    const out: JournalRecord[] = [];
    for (const raw of text.split('\n')) {
        if (raw.trim() === '') continue;
        let parsed: unknown;
        try {
            parsed = JSON.parse(raw);
        } catch {
            continue;
        }
        if (parsed === null || typeof parsed !== 'object') continue;
        const record = parsed as Record<string, unknown>;
        if (record['type'] === 'checkpoint') {
            if (
                typeof record['turn'] === 'number' &&
                typeof record['collapsed'] === 'number' &&
                typeof record['logSeq'] === 'number' &&
                Array.isArray(record['entries'])
            ) {
                out.push(parsed as JournalRecord);
            }
        } else if (record['type'] === 'append') {
            if (Array.isArray(record['entries'])) out.push(parsed as JournalRecord);
        } else if (record['type'] === 'turn.start') {
            if (typeof record['turn'] === 'number' && typeof record['turnId'] === 'string') {
                out.push(parsed as JournalRecord);
            }
        } else if (record['type'] === 'tool.start') {
            if (
                typeof record['turn'] === 'number' &&
                typeof record['toolCallId'] === 'string' &&
                typeof record['toolName'] === 'string'
            ) {
                out.push(parsed as JournalRecord);
            }
        }
    }
    return out;
}

/**
 * 未闭合的 tool-call：扫一遍条目，给**有调用、没有结果**的调用补一条 `error-text`。
 *
 * 插入位置 = 该 assistant 消息后面连续的 tool 消息之后（尽量贴近调用本身；AI SDK
 * 要求 tool-call 后跟 tool-result，补在文件末尾在多数 provider 上也能过，但位置越准越好）。
 */
export function repairDanglingToolCalls(
    entries: readonly TranscriptEntry[],
    turn?: number,
): TranscriptEntry[] {
    const out: TranscriptEntry[] = [];
    for (let i = 0; i < entries.length; i++) {
        const entry = entries[i]!;
        out.push(entry);
        const calls = toolCallsOf(entry);
        if (calls.length === 0) continue;
        // 这个 assistant 后面连续的 tool 消息里已经回答了哪些
        const resolved = new Set<string>();
        let end = i + 1;
        while (end < entries.length && entries[end]!.message.role === 'tool') {
            for (const id of toolResultsOf(entries[end]!)) resolved.add(id);
            end += 1;
        }
        const missing = calls.filter((call) => !resolved.has(call.id));
        if (missing.length === 0) continue;
        out.push({
            origin: 'self',
            ...(turn === undefined ? {} : { turn }),
            message: {
                role: 'tool',
                content: missing.map((call) => ({
                    type: 'tool-result',
                    toolCallId: call.id,
                    toolName: call.name,
                    output: {
                        type: 'error-text',
                        value: '进程在工具执行期间重启：这次调用没有返回结果，结局未知。不要自动重试有副作用的操作，先确认现场。',
                    },
                })),
            },
        });
    }
    return out;
}

function toolCallsOf(entry: TranscriptEntry): Array<{ id: string; name: string }> {
    const { message } = entry;
    if (message.role !== 'assistant' || !Array.isArray(message.content)) return [];
    const out: Array<{ id: string; name: string }> = [];
    for (const part of message.content) {
        if (part.type === 'tool-call') out.push({ id: part.toolCallId, name: part.toolName });
    }
    return out;
}

function toolResultsOf(entry: TranscriptEntry): string[] {
    const { message } = entry;
    if (message.role !== 'tool' || !Array.isArray(message.content)) return [];
    const out: string[] = [];
    for (const part of message.content) {
        if (part.type === 'tool-result') out.push(part.toolCallId);
    }
    return out;
}

/** 从记录还原快照；`openTurn` 非空 = 最后一轮没走到 checkpoint。 */
export function replayJournal(records: readonly JournalRecord[]): {
    snapshot: JournalSnapshot;
    openTurn?: JournalTurn;
} {
    let snapshot: JournalSnapshot = { turn: 0, collapsed: 0, entries: [], logSeq: 0 };
    let openTurn: JournalTurn | undefined;
    /** 工具执行前就落盘的调用：本步还没收尾，条目里还没有它 */
    const pendingTools = new Map<string, { turn: number; toolCallId: string; toolName: string; input: unknown }>();
    const settleTool = (id: string): void => {
        pendingTools.delete(id);
    };
    for (const record of records) {
        switch (record.type) {
            case 'checkpoint':
                snapshot = {
                    turn: record.turn,
                    collapsed: record.collapsed,
                    entries: record.entries,
                    logSeq: record.logSeq,
                    ...(record.usage === undefined ? {} : { usage: record.usage }),
                };
                openTurn = undefined;
                pendingTools.clear();
                break;
            case 'turn.start':
                openTurn = { turn: record.turn, turnId: record.turnId };
                pendingTools.clear();
                break;
            case 'tool.start':
                pendingTools.set(record.toolCallId, {
                    turn: record.turn,
                    toolCallId: record.toolCallId,
                    toolName: record.toolName,
                    input: record.input,
                });
                break;
            case 'append': {
                snapshot = { ...snapshot, entries: [...snapshot.entries, ...record.entries] };
                // 这一步已经正常收尾：assistant 的 tool-call 进了条目，pre-execution 那笔就作数了
                for (const entry of record.entries) for (const call of toolCallsOf(entry)) settleTool(call.id);
                break;
            }
        }
    }
    // 工具执行中途崩溃：条目里根本没有这次调用（本步没到 onStepTranscript）。
    // 补 assistant 的 tool-call + 一条 error-text 结果，让「我起过什么」留在上下文里。
    // 先算一遍条目里已有的调用：journal 顺序可能把 tool.start 写在 append 之后（重放不保证业务顺序）。
    const present = new Set<string>();
    for (const entry of snapshot.entries) for (const call of toolCallsOf(entry)) present.add(call.id);
    for (const pending of pendingTools.values()) {
        if (present.has(pending.toolCallId)) continue;
        snapshot = {
            ...snapshot,
            entries: [
                ...snapshot.entries,
                {
                    origin: 'self',
                    turn: pending.turn,
                    message: {
                        role: 'assistant',
                        content: [
                            {
                                type: 'tool-call',
                                toolCallId: pending.toolCallId,
                                toolName: pending.toolName,
                                input: pending.input,
                            },
                        ],
                    },
                },
            ],
        };
    }
    // 水位至少到「transcript 里出现过的最大公共序号」：轮内 append 的用户消息可能早于
    // 轮末快照的 logSeq 落盘，崩溃后若水位停在上一个 checkpoint，回放会把同一句再塞一遍。
    const maxSeq = snapshot.entries.reduce((max, entry) => Math.max(max, entry.seq ?? 0), snapshot.logSeq);
    snapshot = { ...snapshot, logSeq: maxSeq };
    return { snapshot, ...(openTurn === undefined ? {} : { openTurn }) };
}

/** 原子重写：先写 `.tmp` 再 rename（读侧永远看到完整的一份） */
function writeAtomic(file: string, text: string): void {
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    try {
        writeFileSync(tmp, text, 'utf8');
        renameSync(tmp, file);
    } catch (error) {
        try {
            unlinkSync(tmp);
        } catch {
            /* 本来就没写出来 */
        }
        throw error;
    }
}

/** 丢掉没有结尾换行的最后一行（写到一半的 append） */
function repairTornTail(file: string): void {
    let text: string;
    try {
        text = readFileSync(file, 'utf8');
    } catch {
        return;
    }
    if (text === '' || text.endsWith('\n')) return;
    const cut = text.lastIndexOf('\n');
    try {
        writeAtomic(file, cut < 0 ? '' : text.slice(0, cut + 1));
    } catch {
        /* 修不了就照常读：parseJournal 会跳过那半行 */
    }
}

/**
 * 造一个日志句柄。所有写操作**失败只告警**：日志丢一行是上下文损失，让整轮聊天炸掉更糟。
 */
export function createSessionJournal(file: string): SessionJournal {
    let warned = false;
    /** 第一次写之前补换行：上一进程可能死在一次 append 的中间 */
    let prepared = false;

    const warn = (error: unknown): void => {
        if (warned) return;
        warned = true;
        console.warn(`[session-journal] 写盘失败（本条起不再重复告警）：${(error as Error).message}`);
    };

    const prepare = (): void => {
        if (prepared) return;
        prepared = true;
        try {
            mkdirSync(dirname(file), { recursive: true });
            if (existsSync(file)) {
                const text = readFileSync(file, 'utf8');
                if (text !== '' && !text.endsWith('\n')) appendFileSync(file, '\n');
            }
        } catch (error) {
            warn(error);
        }
    };

    const write = (record: JournalRecord): void => {
        prepare();
        try {
            appendFileSync(file, line(record), 'utf8');
        } catch (error) {
            warn(error);
        }
    };

    return {
        load() {
            repairTornTail(file);
            let text: string;
            try {
                text = readFileSync(file, 'utf8');
            } catch {
                return undefined;
            }
            const records = parseJournal(text);
            if (records.length === 0) return undefined;
            const { snapshot, openTurn } = replayJournal(records);
            if (openTurn === undefined) return snapshot;
            // 未闭合的轮：补工具结果（结局未知），并立刻落一份修复后的 checkpoint
            const repaired = repairDanglingToolCalls(snapshot.entries, openTurn.turn);
            const fixed: JournalSnapshot = { ...snapshot, entries: repaired };
            if (repaired.length !== snapshot.entries.length) {
                try {
                    writeAtomic(file, line(checkpointOf(fixed)));
                } catch (error) {
                    warn(error);
                }
            }
            return fixed;
        },
        begin(turn) {
            write({ type: 'turn.start', at: localISOString(), turn: turn.turn, turnId: turn.turnId });
        },
        append(entries) {
            if (entries.length === 0) return;
            write({ type: 'append', at: localISOString(), entries: [...entries] });
        },
        toolStart(call) {
            write({
                type: 'tool.start',
                at: localISOString(),
                turn: call.turn,
                toolCallId: call.toolCallId,
                toolName: call.toolName,
                input: call.input,
            });
        },
        commit(snapshot) {
            try {
                mkdirSync(dirname(file), { recursive: true });
                writeAtomic(file, line(checkpointOf(snapshot)));
            } catch (error) {
                warn(error);
            }
        },
    };
}

function checkpointOf(snapshot: JournalSnapshot): JournalRecord {
    return {
        type: 'checkpoint',
        at: localISOString(),
        turn: snapshot.turn,
        collapsed: snapshot.collapsed,
        logSeq: snapshot.logSeq,
        ...(snapshot.usage === undefined ? {} : { usage: snapshot.usage }),
        entries: snapshot.entries,
    };
}
