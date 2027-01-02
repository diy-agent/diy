// timeline.ts —— 把扁平的 AgentItem[] 归成「一条消息 + 过程折叠组」的展示块（批 18 / u56 阶段 1d）。
//
// 为什么需要：主 app（diy）的聊天面按**轮**展示 —— 同一轮的 bot 条目归成一条消息，相邻的
// 思考 / 工具 / 压缩收进一个 Trace 折叠组，文本正文直接露出（2026-12-18 用户：文本不该被总折叠吃掉）。
// 共享的 AgentChat 之前是逐 item 平铺；这里把分组规则抽成**纯函数**，供共享组件可选地开「按轮」渲染。
//
// 规则（对齐 entity-chat 的 displayOf / ProcessGroup）：
//   · 同一 `data.turnId` + 同一作者 的连续条目归一条 assistant 消息；
//   · `text`（chat）直接成块；`reasoning` / `tool` / 压缩（type='compact' 或 notice 带 data.compact）
//     连续相邻时归进一个 `process` 组；
//   · `ask` / `error` 是硬边界：各自独立成块，并把过程组切断；
//   · 无作者的 notice 条目独立成条（不归任何助手消息）。

import type { AgentAuthor, AgentItem } from '@diy-agent/agent-protocol';

export type AgentProcessRun =
    | { kind: 'reasoning'; item: AgentItem }
    | { kind: 'tool'; item: AgentItem }
    | { kind: 'compact'; item: AgentItem };

export type AgentTimelineBlock =
    | { kind: 'text'; item: AgentItem }
    | { kind: 'process'; runs: readonly AgentProcessRun[] }
    | { kind: 'notice'; item: AgentItem }
    | { kind: 'ask'; item: AgentItem }
    | { kind: 'error'; item: AgentItem };

export type AgentTimelineRole = 'user' | 'assistant' | 'notice';

export interface AgentTimelineEntry {
    /** React key（assistant 条目 = turnId:authorId；其余 = item.id） */
    key: string;
    turnId: string;
    role: AgentTimelineRole;
    author?: AgentAuthor;
    /** 这一条的开始时刻（第一条 item 的 at） */
    at: number;
    blocks: readonly AgentTimelineBlock[];
}

function turnIdOf(item: AgentItem): string {
    const turnId = item.data?.['turnId'];
    return typeof turnId === 'string' ? turnId : '';
}

/** 这条 item 是不是「过程」（思考 / 工具 / 压缩），是就给出对应的 run */
function processRunOf(item: AgentItem): AgentProcessRun | undefined {
    if (item.type === 'reasoning') return { kind: 'reasoning', item };
    if (item.type === 'tool') return { kind: 'tool', item };
    if (item.type === 'compact') return { kind: 'compact', item };
    // 只认新形压缩卡（kind:'compaction' + trigger.label）：旧形（kind:'result'）缺字段，
    // 没曲线索可画 → 当普通 notice 露原文（不丢信息）
    const compact = item.data?.['compact'] as { kind?: unknown; trigger?: unknown } | undefined;
    if (
        item.type === 'notice' &&
        typeof compact === 'object' &&
        compact !== null &&
        compact.kind === 'compaction' &&
        typeof (compact.trigger as { label?: unknown } | null | undefined)?.label === 'string'
    ) {
        return { kind: 'compact', item };
    }
    return undefined;
}

function roleOf(item: AgentItem): AgentTimelineRole {
    if (item.author === undefined) return 'notice';
    return item.author.role === 'human' ? 'user' : 'assistant';
}

/** 正文字符（chat 条目）—— 复制按钮用 */
export function textOfEntry(entry: AgentTimelineEntry): string {
    return entry.blocks
        .filter((block): block is { kind: 'text'; item: AgentItem } => block.kind === 'text')
        .map((block) => block.item.text ?? '')
        .filter((text) => text !== '')
        .join('\n\n');
}

/** 扁平 items → 按轮分组的展示条目 */
export function buildAgentTimeline(items: readonly AgentItem[]): AgentTimelineEntry[] {
    const entries: AgentTimelineEntry[] = [];

    interface MutableEntry {
        key: string;
        turnId: string;
        role: AgentTimelineRole;
        author?: AgentAuthor;
        at: number;
        blocks: AgentTimelineBlock[];
        /** 尚未收口的过程组 */
        process?: AgentProcessRun[];
    }
    let cur: MutableEntry | undefined;
    /** 同一 (turnId, authorId) 可能被用户插话打断成多段 —— key 得唯一（首段不加后缀） */
    const seenKeys = new Map<string, number>();

    const flushProcess = (entry: MutableEntry): void => {
        if (entry.process !== undefined && entry.process.length > 0) {
            entry.blocks.push({ kind: 'process', runs: entry.process });
        }
        entry.process = undefined;
    };
    const close = (): void => {
        if (cur === undefined) return;
        flushProcess(cur);
        entries.push({
            key: cur.key,
            turnId: cur.turnId,
            role: cur.role,
            ...(cur.author === undefined ? {} : { author: cur.author }),
            at: cur.at,
            blocks: cur.blocks,
        });
        cur = undefined;
    };

    for (const item of items) {
        // 无 author 的 chat 条目是 diy 的**结论**（`publishConclusion` 的 `c-*`，scope='trace'、只留档）：
        // 同一句话在 msg-* 的流式回复里已经显示过 —— 不进时间线（对齐 chat-core buildTimeline）。
        if (item.type === 'chat' && item.author === undefined) continue;
        const role = roleOf(item);
        const turnId = turnIdOf(item);
        const run = processRunOf(item);

        if (role === 'user') {
            // 用户消息各自独立成条（不并进助手条目）
            close();
            const block: AgentTimelineBlock = { kind: 'text', item };
            entries.push({
                key: item.id,
                turnId,
                role: 'user',
                ...(item.author === undefined ? {} : { author: item.author }),
                at: item.at,
                blocks: [block],
            });
            continue;
        }

        if (role === 'notice') {
            // 无作者的系统条目：独立成条（压缩类 notice 也走这里：它没有轮归属）
            close();
            const block: AgentTimelineBlock =
                run !== undefined
                    ? { kind: 'process', runs: [run] }
                    : item.type === 'ask'
                      ? { kind: 'ask', item }
                      : item.type === 'error'
                        ? { kind: 'error', item }
                        : { kind: 'notice', item };
            entries.push({ key: item.id, turnId, role: 'notice', at: item.at, blocks: [block] });
            continue;
        }

        // assistant：同一 turnId + 同一作者连续才并入同一条
        const authorId = item.author?.id ?? '';
        if (cur === undefined || cur.turnId !== turnId || (cur.author?.id ?? '') !== authorId) {
            close();
            const baseKey = `${turnId}:${authorId}`;
            const nth = seenKeys.get(baseKey) ?? 0;
            seenKeys.set(baseKey, nth + 1);
            cur = {
                key: nth === 0 ? baseKey : `${baseKey}#${nth}`,
                turnId,
                role: 'assistant',
                ...(item.author === undefined ? {} : { author: item.author }),
                at: item.at,
                blocks: [],
            };
        }

        if (run !== undefined) {
            (cur.process ??= []).push(run);
            continue;
        }
        if (item.type === 'chat') {
            flushProcess(cur);
            cur.blocks.push({ kind: 'text', item });
            continue;
        }
        if (item.type === 'ask') {
            flushProcess(cur);
            cur.blocks.push({ kind: 'ask', item });
            continue;
        }
        if (item.type === 'error') {
            flushProcess(cur);
            cur.blocks.push({ kind: 'error', item });
            continue;
        }
        // 其余类型（notice 等）：先收口过程组，再按条目原样成块
        flushProcess(cur);
        cur.blocks.push({ kind: 'notice', item });
    }
    close();
    return entries;
}

/**
 * 过程组标题（对齐 diy 的 ProcessGroup）：
 *   「执行了 N 步 · 思考 N 段 · 压缩 N 次」；有工具失败时标上「（K 步失败）」；
 *   运行中（有 streaming/pending 工具）写「正在执行 N 步…」。
 */
export function processSummaryOf(runs: readonly AgentProcessRun[]): string {
    const tools = runs.filter((run): run is { kind: 'tool'; item: AgentItem } => run.kind === 'tool');
    const thinks = runs.filter((run) => run.kind === 'reasoning').length;
    const compacts = runs.filter((run) => run.kind === 'compact').length;
    const running = tools.filter((run) => run.item.status === 'streaming' || run.item.status === 'pending').length;
    // 失败判定：通用协议用 status='failed'；diy 的 tool 条目把失败放在 data.state='error'
    const failed = tools.filter(
        (run) => run.item.status === 'failed' || run.item.data?.['state'] === 'error',
    ).length;
    const parts: string[] = [];
    if (tools.length > 0) {
        parts.push(
            running > 0
                ? `正在执行 ${tools.length} 步…`
                : failed > 0
                  ? `执行了 ${tools.length} 步（${failed} 步失败）`
                  : `执行了 ${tools.length} 步`,
        );
    }
    if (thinks > 0) parts.push(`思考 ${thinks} 段`);
    if (compacts > 0) parts.push(`压缩 ${compacts} 次`);
    return parts.join(' · ');
}
