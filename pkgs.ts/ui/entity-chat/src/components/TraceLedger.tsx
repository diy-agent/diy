// TraceLedger —— **按轮分组的事件账本**：用运行机制的样子看这次会话（u30）。
//
// 用户 2026-12-09：
//   「可以做成 dsh 类似的 Chat/Trajectory 2 个 view，我们可以叫 trace，
//     然后用技术监控的形式表现会话，更贴近实际运行机制」
//   参考 `~/git-ref/deepseek-harness/packages/client/ui-trajectory/`。
//
// 与 dsh 的关系（照它学的那几点，不是照抄）：
//   · **一行 = 一个可读步骤**，不是一条原始 span。dsh 的 `TrajectoryCellKind` 是
//     `system / user / context / compacted / message / tool / subtool`；
//     我们这边落成 `轮头 / 模型请求 / 工具 / 压缩`，因为 diy2 的一次模型调用本身就
//     带着「system + 历史 + 本轮 + tools」四段的体量（`diy2.request.*`）。
//   · **轮是分组单位**：人问的永远是「这一轮为什么这么大 / 为什么慢」，不是「第 37 条 span」。
//   · **指标挨着行**：耗时、token、花费、首字。不然只是一份日志。
//
// 与「对话」视图的分工：那个说「谁说了什么」（给人读），这个说「机器做了什么」
// （给排查读）。两个视图看**同一份数据**，数字必须对得上。
//
// 2026-12-11 用户改形态（两条需求 u60 / u61）：
//   「做执行卡的列表变成 table，可以排序，右侧详情可以点开，形式类似 drawer，
//     和老 diy1 app 的任务表的任务详情一样，点击一下弹出，再点一下消失」
// 于是「左列表 + 右常驻半屏」变成「一张可排序的表 + 右滑的 Sheet」。为什么这样更好：
//   · 半屏把两边的宽度都压到 340px 左右（真机会话区只有约 680px），正文没法读；
//   · 表格能按耗时 / token / 花费 / 体量排 —— 「这一轮时间都去哪了」不用逐个点开；
//   · 抽屉是**覆盖**：读详情时表的列不重新折行，关掉就回到原处。

import { ArrowDown, ArrowUp, ChevronsUpDown } from 'lucide-react';
import * as React from 'react';

import {
    Button,
    MessageScroller,
    MessageScrollerButton,
    MessageScrollerContent,
    MessageScrollerProvider,
    MessageScrollerViewport,
    Select,
    SelectContent,
    SelectItem,
    SelectTrigger,
    SelectValue,
    Sheet,
    SheetContent,
    Table,
    TableBody,
    TableCell,
    TableHead,
    TableHeader,
    TableRow,
} from '@diy-agent/ui-shadcn';

import { diy2 as client } from '../store';
import { intentFromArgs, toolTargetFromArgs } from '../surfaces/shared';
import { bytesOf, reconcileSystem, shapeOfRawBody } from '../lib/raw-reconcile';
import { yamlOfRawBody, yamlOfValue } from '../lib/raw-yaml';
import { CodePane, FoldHeader, SideBySideDiff } from './CodePane';

/** 后端 `agent_turn_requests` 的一行（`/api/traces/requests`；117/119 起逐请求落库） */
export interface TurnRequestView {
    id: number;
    chatId: string;
    botId: string;
    turn: number;
    turnId: string;
    step: number;
    kind: 'main' | 'vision';
    modelKey: string | null;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number | null;
    cacheWriteTokens: number | null;
    cost: number | null;
    durationMs: number | null;
    status: string | null;
    finishReason: string | null;
    at: number;
}

/** 内存出口的一条 span（与后端 `RecentSpanEntry` 同形） */
export interface RecentSpan {
    name: string;
    trace_id: string;
    span_id: string;
    parent_id?: string;
    at: string;
    duration_ms?: number;
    status?: string;
    attrs?: Record<string, unknown>;
    /** 单调递增：同一毫秒内的两条也能排定先后，也是合并/去重的键 */
    seq: number;
}

function ms(value: number | undefined): string {
    if (value === undefined) return '—';
    if (value >= 1000) return `${(value / 1000).toFixed(2)}s`;
    return `${String(value)}ms`;
}

/** 账本最多留多少条 span（与后端内存环缺省容量同量级；超过就丢最旧的） */
export const SPAN_WINDOW = 500;

/**
 * 两批 span 合并（`incoming` 叠在 `current` 上），按 `seq` 去重、保新、裁到窗口。
 *
 * 为什么不能用「后来的直接盖掉前面的」：两路数据是**并发**的 ——
 *   · 进视图时拉一次 `/api/traces/recent` 快照（带网络往返，几十毫秒）；
 *   · 同时已经在收推送（每 2 秒轮询已删，改成 span 一结束就来）。
 * 快照晚到就会把已推来的那几条盖掉，表现为「一闪就没了」；反过来盖掉快照也会
 * 丢「进来之前跑过什么」。按 `seq`（后端单调递增，全局唯一）合才对。
 */
export function mergeSpans(incoming: readonly RecentSpan[], current: readonly RecentSpan[] | undefined): RecentSpan[] {
    const bySeq = new Map<number, RecentSpan>();
    for (const span of current ?? []) bySeq.set(span.seq, span);
    for (const span of incoming) bySeq.set(span.seq, span);
    const merged = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
    return merged.length > SPAN_WINDOW ? merged.slice(merged.length - SPAN_WINDOW) : merged;
}

function kb(bytes: number | undefined): string {
    if (bytes === undefined) return '—';
    if (bytes >= 1_048_576) return `${(bytes / 1_048_576).toFixed(1)}MB`;
    if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)}KB`;
    return `${String(bytes)}B`;
}

function usd(value: unknown): string | undefined {
    if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
    return value >= 0.01 ? `$${value.toFixed(3)}` : `$${value.toFixed(5)}`;
}

const num = (value: unknown): number | undefined => (typeof value === 'number' ? value : undefined);
const str = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);

/** 一行的「种类」——决定左侧标签的措辞与配色（对齐 dsh 的 cell kind 用意） */
type RowKind = 'turn' | 'user' | 'request' | 'tool' | 'compact';

/**
 * 一条账本记录。
 *
 * `kind` 不直接等于 span 名：**一次 `diy2.llm.request` 就是人眼里的一行「模型请求」**，
 * 而不是「llm span + 它的 8 个属性」。把 span 翻译成人话是这一层的职责。
 */
interface LedgerRow {
    kind: RowKind;
    /** 主标题（人话） */
    title: string;
    /** 副标题（工具名 / 模型名 / 压缩结果……） */
    subtitle?: string;
    at: string;
    durationMs?: number;
    failed: boolean;
    /** 关键指标：一律「标签 + 值」，渲染成等宽小字 */
    metrics: { key: string; text: string }[];
    /** 展开后的详细属性（优先于人肉挑选的指标） */
    attrs: Record<string, unknown>;
    /** **还在跑**（进行中的工具）：span 要等结束才有，这一行来自对话条目 */
    live?: boolean;
    /**
     * 请求行：这一轮的**第几次**模型调用（1 起）。
     *
     * 用来对上 `/api/traces/inspect` 的 `requests[i]`：那边也是按发生顺序排的，
     * 比用时间戳字符串匹配稳（两边格式差一个毫秒就会跟丢）。
     */
    requestIndex?: number;
    /** 工具行：调用的工具名（用来与 `toolCalls` 对账） */
    toolName?: string;
    /**
     * 相对**上一次模型请求**的增量摘要（u38）：`+2 条 · +685 B · system 未变 · 工具 未变`。
     *
     * 只从 span 算（`diy2.request.*`）—— 不进 inspect、不等落盘，所以账本一渲染就有；
     * 点开后的逐条差异是服务端算的（`inspect.deltas`），两边口径同源。
     */
    deltaBadge?: string;
}

/**
 * 这次请求相对上一次变了什么（只用 span 上的 `diy2.request.*`）。
 *
 * 字节 / 条数来自 span；system 靠 `system_hash`（内容关时也算真指纹，见 llm-content 的修正）；
 * 工具靠 `tools_bytes` + 名单。**判不出就写「未知」** —— 不说成「未变」。
 */
function deltaBadgeOf(previous: RecentSpan | undefined, current: RecentSpan): string {
    if (previous === undefined) {
        // 第一次请求：说它**带上了什么**（用户 2026-12-10：「第一行不能是空的」）
        const attrs = current.attrs ?? {};
        const system = num(attrs['diy2.request.system_bytes']);
        const chunks = num(attrs['diy2.request.system_chunks']);
        const tools = num(attrs['diy2.request.tools_bytes']);
        const toolsCount = num(attrs['diy2.request.tools_count']);
        const count = num(attrs['diy2.request.messages_count']);
        const initial: string[] = [];
        if (system !== undefined) {
            initial.push(
                `system ${kb(system)}${chunks === undefined || chunks === 0 ? '' : `（${String(chunks)} 节）`}`,
            );
        }
        if (tools !== undefined)
            initial.push(`工具 ${kb(tools)}${toolsCount === undefined ? '' : `（${String(toolsCount)} 个）`}`);
        if (count !== undefined) initial.push(`${String(count)} 条输入`);
        return initial.length === 0 ? '初始请求' : `初始请求 · ${initial.join(' · ')}`;
    }
    const a = previous.attrs ?? {};
    const b = current.attrs ?? {};
    const parts: string[] = [];
    const countA = num(a['diy2.request.messages_count']);
    const countB = num(b['diy2.request.messages_count']);
    if (countA !== undefined && countB !== undefined && countA !== countB) {
        const delta = countB - countA;
        parts.push(`${delta > 0 ? '+' : '−'}${String(Math.abs(delta))} 条`);
    }
    const bytesA = num(a['diy2.request.messages_bytes']);
    const bytesB = num(b['diy2.request.messages_bytes']);
    if (bytesA !== undefined && bytesB !== undefined && bytesA !== bytesB) {
        const delta = bytesB - bytesA;
        parts.push(`${delta > 0 ? '+' : '−'}${kb(Math.abs(delta))}`);
    }
    const hashA = str(a['diy2.request.system_hash']);
    const hashB = str(b['diy2.request.system_hash']);
    parts.push(
        hashA === undefined || hashB === undefined
            ? 'system 未知（无指纹）'
            : hashA === hashB
              ? 'system 未变'
              : 'system 变了',
    );
    const toolsA = num(a['diy2.request.tools_bytes']);
    const toolsB = num(b['diy2.request.tools_bytes']);
    const namesA = str(a['diy2.request.tool_names']);
    const namesB = str(b['diy2.request.tool_names']);
    if (toolsA !== undefined && toolsB !== undefined && namesA !== undefined && namesB !== undefined) {
        parts.push(toolsA === toolsB && namesA === namesB ? '工具 未变' : '工具 变了');
    }
    return parts.length === 0 ? '构成未变' : parts.join(' · ');
}

/** 一次模型请求 → 一行 */
function requestRowOf(span: RecentSpan, requestIndex: number): LedgerRow {
    const attrs = span.attrs ?? {};
    const metrics: { key: string; text: string }[] = [];
    const model = str(attrs['gen_ai.request.model']);
    const tokensIn = num(attrs['gen_ai.usage.input_tokens']);
    const tokensOut = num(attrs['gen_ai.usage.output_tokens']);
    if (tokensIn !== undefined) metrics.push({ key: 'tok', text: `${String(tokensIn)}→${String(tokensOut ?? 0)}` });
    const cost = usd(attrs['gen_ai.usage.cost']);
    if (cost !== undefined) metrics.push({ key: 'cost', text: cost });
    const ttfb = num(attrs['diy2.llm.ttfb_ms']);
    if (ttfb !== undefined) metrics.push({ key: 'ttfb', text: ms(ttfb) });
    // 四段体量：这是「这一轮为什么这么大」的唯一直接答案
    const system = num(attrs['diy2.request.system_bytes']);
    const tools = num(attrs['diy2.request.tools_bytes']);
    const messages = num(attrs['diy2.request.messages_bytes']);
    if (system !== undefined) metrics.push({ key: 'sys', text: kb(system) });
    if (tools !== undefined) metrics.push({ key: 'tools', text: kb(tools) });
    if (messages !== undefined) metrics.push({ key: 'msgs', text: kb(messages) });
    const count = num(attrs['diy2.request.messages_count']);
    if (count !== undefined) metrics.push({ key: '条数', text: String(count) });
    const finish = str(attrs['diy2.llm.finish_reason']);
    if (finish !== undefined) metrics.push({ key: '结束', text: finish });
    // 思考量（u103）：span 上只有字数没有正文（正文在对话条目流里）。
    // 先在行上把「这一步想了多少」说出来 —— 完整思考内容要等条目流接进执行视图。
    const thinkChars = num(attrs['diy2.llm.reasoning_chars']);
    if (thinkChars !== undefined && thinkChars > 0) metrics.push({ key: '思考', text: `${String(thinkChars)} 字` });
    return {
        kind: 'request',
        title: '模型请求',
        ...(model === undefined ? {} : { subtitle: model }),
        at: span.at,
        ...(span.duration_ms === undefined ? {} : { durationMs: span.duration_ms }),
        failed: span.status === 'error',
        metrics,
        attrs,
        requestIndex,
    };
}

/** 一条 DB 请求（`agent_turn_requests`）→ 一行；trace span 只补体量 / 增量 / 重详情 attrs */
function requestRowOfDb(
    request: TurnRequestView,
    span: RecentSpan | undefined,
    requestIndex: number,
): LedgerRow {
    const attrs = span?.attrs ?? {};
    const metrics: { key: string; text: string }[] = [];
    metrics.push({ key: 'tok', text: `${String(request.inputTokens)}→${String(request.outputTokens)}` });
    const cost = usd(request.cost);
    if (cost !== undefined) metrics.push({ key: 'cost', text: cost });
    const ttfb = num(attrs['diy2.llm.ttfb_ms']);
    if (ttfb !== undefined) metrics.push({ key: 'ttfb', text: ms(ttfb) });
    const system = num(attrs['diy2.request.system_bytes']);
    const tools = num(attrs['diy2.request.tools_bytes']);
    const messages = num(attrs['diy2.request.messages_bytes']);
    if (system !== undefined) metrics.push({ key: 'sys', text: kb(system) });
    if (tools !== undefined) metrics.push({ key: 'tools', text: kb(tools) });
    if (messages !== undefined) metrics.push({ key: 'msgs', text: kb(messages) });
    const count = num(attrs['diy2.request.messages_count']);
    if (count !== undefined) metrics.push({ key: '条数', text: String(count) });
    const finish = request.finishReason ?? str(attrs['diy2.llm.finish_reason']);
    if (finish !== undefined) metrics.push({ key: '结束', text: finish });
    const thinkChars = num(attrs['diy2.llm.reasoning_chars']);
    if (thinkChars !== undefined && thinkChars > 0) metrics.push({ key: '思考', text: `${String(thinkChars)} 字` });

    const rawModel = request.modelKey ?? str(attrs['gen_ai.request.model']);
    const subtitle =
        request.kind === 'vision'
            ? rawModel === undefined
                ? 'vision'
                : `vision · ${rawModel}`
            : rawModel;
    const durationMs = request.durationMs ?? span?.duration_ms;
    return {
        kind: 'request',
        title: '模型请求',
        ...(subtitle === undefined ? {} : { subtitle }),
        at: new Date(request.at).toISOString(),
        ...(durationMs === undefined ? {} : { durationMs }),
        failed: request.status === 'error' || span?.status === 'error',
        metrics,
        attrs,
        requestIndex,
    };
}

/**
 * span 上的工具入参。
 *
 * `langfuse.observation.input` 是一份 JSON 文本（工具入参基本都是对象），超长会被
 * 写侧加上 `…(+N chars)` 尾巴 —— 解析前先削掉，否则 `JSON.parse` 必挂，
 * 那就回到了「一坨半截 JSON」的老毛病。
 */
function toolArgsOf(attrs: Record<string, unknown>): unknown {
    const raw = str(attrs['langfuse.observation.input']);
    if (raw === undefined) return undefined;
    const text = raw.replace(/…\(\+\d+ chars\)$/, '');
    try {
        return JSON.parse(text);
    } catch {
        // 被截断的 JSON（写侧只留了前 N 字符）：把**前面几个有用的键**捞出来。
        // 不挖的话就回到老毛病 —— 行上显示 `{"command":"rg -n foo` 这种半截 JSON。
        const salvaged: Record<string, string> = {};
        for (const key of ['description', 'command', 'path', 'question', 'url']) {
            const matched = new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`).exec(text);
            const value = matched?.[1];
            if (value === undefined) continue;
            try {
                salvaged[key] = JSON.parse(`"${value}"`) as string;
            } catch {
                salvaged[key] = value;
            }
        }
        return Object.keys(salvaged).length === 0 ? undefined : salvaged;
    }
}

/**
 * 工具行的 cwd：执行目录。
 *
 * 家目录缩写成 `~`（一行里 `/Users/ccc/...` 占掉半个屏），其余原样 —— 短的能一眼认，
 * 长的交给 CSS 截断（行上不自己砍字，否则复制出来是错的）。
 */
function cwdOf(args: unknown): string | undefined {
    if (args === null || typeof args !== 'object') return undefined;
    const value = (args as Record<string, unknown>)['cwd'];
    if (typeof value !== 'string' || value.trim() === '') return undefined;
    const trimmed = value.trim();
    return trimmed.replace(/^\/Users\/[^/]+/, '~');
}

/**
 * 一次工具调用 → 一行。
 *
 * 行上要的是**和对话页同一句**（用户 2026-12-13：「执行的每个 event 需要抽取最重要、最明显、
 * 和对话页面一致的核心信息」，参考 dsh 的 Trajectory）：对话页用 `intentOf`（工具自报的
 * 「在干什么」）与 `toolTargetOf`（bash 取首段命令、读写取文件名），**这里就调同一份函数**，
 * 不再自己 `slice(0, 60)` 切 JSON —— 两页各自写一套是它们对不上的根因。
 */
export function toolRowOf(span: RecentSpan): LedgerRow {
    const attrs = span.attrs ?? {};
    const name = str(attrs['gen_ai.tool.name']) ?? span.name.replace('diy2.tool.', '');
    const args = toolArgsOf(attrs);
    const intent = intentFromArgs(args);
    const target = toolTargetFromArgs(args);
    const cwd = cwdOf(args);
    // bash / pwsh：用户 2026-12-13「bash 显示 description/cwd」——两句都要在行上，
    // 光有命令首段看不出“在哪个目录跑的”（同一个 `./sha.sh` 在不同目录是两个意思）
    const core =
        cwd === undefined
            ? (intent ?? target)
            : [intent ?? target, cwd].filter((part): part is string => part !== undefined).join(' · ');
    const metrics: { key: string; text: string }[] = [];
    // 入参只在详情里看（行上是命令/目标）；展开时仍给原文，排查要复制命令
    if (target !== undefined) metrics.push({ key: '目标', text: target });
    if (cwd !== undefined) metrics.push({ key: 'cwd', text: cwd });
    return {
        kind: 'tool',
        title: `工具 ${name}`,
        ...(core === undefined ? {} : { subtitle: core }),
        at: span.at,
        ...(span.duration_ms === undefined ? {} : { durationMs: span.duration_ms }),
        failed: span.status === 'error',
        metrics,
        attrs,
        toolName: name,
    };
}

/**
 * 一次压缩 → 一行。
 *
 * **跳过的不进账本**（`skipped` / `skipped-no-gain`）：每次模型调用前都会试一次压缩，
 * 没越线时它什么都没做 —— 真机上一轮 4 行里有一行是「压缩 194ms 压前 0 条 结果 skipped」，
 * 零信息却占了一行。真正发生了压缩（改了上下文）才是要醒目的事。
 */
function isNoopCompact(span: RecentSpan): boolean {
    const outcome = str(span.attrs?.['diy2.compact.outcome']);
    return outcome === 'skipped' || outcome === 'skipped-no-gain';
}

function compactRowOf(span: RecentSpan): LedgerRow {
    const attrs = span.attrs ?? {};
    const before = num(attrs['diy2.compact.before.entries']);
    const after = num(attrs['diy2.compact.after.entries']);
    const dropped = num(attrs['diy2.compact.dropped']);
    const outcome = str(attrs['diy2.compact.outcome']);
    const metrics: { key: string; text: string }[] = [];
    if (before !== undefined && after !== undefined)
        metrics.push({ key: '条数', text: `${String(before)} → ${String(after)}` });
    else if (before !== undefined) metrics.push({ key: '压前', text: `${String(before)} 条` });
    if (dropped !== undefined) metrics.push({ key: '丢弃', text: `${String(dropped)} 条` });
    if (attrs['diy2.compact.summarized'] === true) metrics.push({ key: '摘要', text: '有' });
    if (outcome === 'cancelled') metrics.push({ key: '结果', text: '已取消' });
    return {
        kind: 'compact',
        title: outcome === 'cancelled' ? '压缩取消' : '压缩',
        at: span.at,
        ...(span.duration_ms === undefined ? {} : { durationMs: span.duration_ms }),
        failed: span.status === 'error',
        metrics,
        attrs,
    };
}

/** 一轮的账本 */
interface LedgerTurn {
    turnId: string;
    /** 这一轮的起点（`diy2.turn` 的开始时间）；缺 turn span 时退回最早一条 */
    at: string;
    durationMs?: number;
    failed: boolean;
    rows: LedgerRow[];
}

/**
 * span 列表 → 按轮分组、按时间排序的账本。
 *
 * 排序规则：轮内按 `at` 升序（读运行过程要从上到下）。子 span 已经带 `diy2.turn.id`（u27），
 * 所以分组是一次遍历，不需要「靠 parent_id 找根再回溯」。
 * `diy2.step` **不作为一行**：它是「一步」这个循环刻度，人读的价值不如它下面的请求/工具，
 * 而它的耗时 = 其中最长那条（重复展示会让「这一轮多久」被算两遍）。
 */
/**
 * 一条工具**条目**（来自对话流，不是 span）。
 *
 * 为什么要混进来（u100）：span 只在工具**结束时**才导出，所以「正在跑的 bash」在执行视图里
 * 根本不存在 —— 而这正是调试时要盯的东西。条目是实时的（`running` → `ok`/`error`），
 * 参数也是**完整的**（span 上那份会被截断）。两者用 `callId` 对齐（span 上 `gen_ai.tool.call.id`）。
 */
export interface ToolItemView {
    readonly callId: string;
    readonly turnId: string;
    readonly name: string;
    readonly args?: unknown;
    readonly state: 'running' | 'ok' | 'error';
    readonly at: number;
    readonly error?: string;
}

function toolRowOfItem(item: ToolItemView): LedgerRow {
    const intent = intentFromArgs(item.args);
    const target = toolTargetFromArgs(item.args);
    const cwd = cwdOf(item.args);
    const core =
        cwd === undefined
            ? (intent ?? target)
            : [intent ?? target, cwd].filter((part): part is string => part !== undefined).join(' · ');
    const metrics: { key: string; text: string }[] = [];
    if (target !== undefined) metrics.push({ key: '目标', text: target });
    if (cwd !== undefined) metrics.push({ key: 'cwd', text: cwd });
    if (item.error !== undefined) metrics.push({ key: '失败', text: item.error });
    return {
        kind: 'tool',
        title: `工具 ${item.name}`,
        ...(core === undefined ? {} : { subtitle: core }),
        at: new Date(item.at).toISOString(),
        failed: item.state === 'error',
        ...(item.state === 'running' ? { live: true } : {}),
        metrics,
        attrs: { 'gen_ai.tool.name': item.name, ...(item.args === undefined ? {} : { 'tool.args': item.args }) },
        toolName: item.name,
    };
}

export function buildLedger(
    spans: readonly RecentSpan[],
    prompts?: Record<string, string>,
    tools?: readonly ToolItemView[],
    requests?: readonly TurnRequestView[],
): LedgerTurn[] {
    const byTurn = new Map<string, RecentSpan[]>();
    for (const span of spans) {
        const turnId = str(span.attrs?.['diy2.turn.id']);
        if (turnId === undefined) continue; // rpc 等不属于任何一轮的，不进账本
        const list = byTurn.get(turnId);
        if (list === undefined) byTurn.set(turnId, [span]);
        else list.push(span);
    }
    const requestsByTurn = new Map<string, TurnRequestView[]>();
    for (const request of requests ?? []) {
        const list = requestsByTurn.get(request.turnId);
        if (list === undefined) requestsByTurn.set(request.turnId, [request]);
        else list.push(request);
    }
    const turnIds = new Set<string>([...byTurn.keys(), ...requestsByTurn.keys()]);
    const turns: LedgerTurn[] = [];
    for (const turnId of turnIds) {
        const list = byTurn.get(turnId) ?? [];
        const dbRequests = [...(requestsByTurn.get(turnId) ?? [])].sort((a, b) => a.at - b.at || a.id - b.id);
        const useDbRequests = dbRequests.length > 0;
        const turnSpan = list.find((span) => span.name === 'diy2.turn');
        const rows: LedgerRow[] = [];
        // 先排序再编号：`requests[i]` 的顺序必须和 `/api/traces/inspect` 一致（它也按发生顺序），
        // 否则「点第 2 次请求」会拿到第 1 次的 system。
        const ordered = [...list].sort((a, b) => a.at.localeCompare(b.at));
        let requestIndex = 0;
        let previousRequest: RecentSpan | undefined;
        for (const span of ordered) {
            if (span.name === 'diy2.llm.request') {
                // DB 请求账存在时请求行以它为主（下面统一加）；老轮次没有行才回退到 span
                if (useDbRequests) continue;
                const row = requestRowOf(span, ++requestIndex);
                row.deltaBadge = deltaBadgeOf(previousRequest, span);
                previousRequest = span;
                rows.push(row);
            } else if (span.name.startsWith('diy2.tool.')) rows.push(toolRowOf(span));
            else if (span.name === 'diy2.compact') {
                if (!isNoopCompact(span)) rows.push(compactRowOf(span));
            }
        }
        if (useDbRequests) {
            // trace span 只按发生顺序配对补「重详情 / 增量徽标」——请求行本身的
            // tok / 花费 / 耗时 / 结束原因是 DB 真源（不依赖 trace 是否还在环里）。
            const llmSpans = ordered.filter((span) => span.name === 'diy2.llm.request');
            for (let index = 0; index < dbRequests.length; index += 1) {
                const request = dbRequests[index]!;
                const span = llmSpans[index];
                const row = requestRowOfDb(request, span, index + 1);
                if (span !== undefined) {
                    const previousSpan = index > 0 ? llmSpans[index - 1] : undefined;
                    if (index === 0 || previousSpan !== undefined) {
                        row.deltaBadge = deltaBadgeOf(index === 0 ? undefined : previousSpan, span);
                    }
                }
                rows.push(row);
            }
        }
        // 工具**条目**里还没有对应 span 的（= 正在跑、或 span 还没导出）：补成行（u100）。
        // 按 `gen_ai.tool.call.id` 对齐，避免同一把工具画两次。
        const spanCalls = new Set(
            list
                .filter((span) => span.name.startsWith('diy2.tool.'))
                .map((span) => str(span.attrs?.['gen_ai.tool.call.id']))
                .filter((id): id is string => id !== undefined),
        );
        for (const item of tools ?? []) {
            if (item.turnId !== turnId) continue;
            // 条目 id 是 `tool-<span 的 call id>`（真机实测：`tool-call_req_...` vs `call_req_...`），
            // 不削掉前缀就永远对不上 —— 每把跑完的工具会在账本里画两遍。
            if (spanCalls.has(item.callId.replace(/^tool-/, ''))) continue;
            rows.push(toolRowOfItem(item));
        }
        // 混进来源之后按**真实时刻**重排（span 的 `+0800` 与条目的 epoch 都要认）
        rows.sort((a, b) => (Date.parse(a.at) || 0) - (Date.parse(b.at) || 0));
        const times = list.map((span) => span.at).sort();
        const requestTimes = dbRequests.map((request) => new Date(request.at).toISOString()).sort();
        const at = turnSpan?.at ?? times[0] ?? requestTimes[0] ?? '';
        const derivedDuration =
            turnSpan?.duration_ms !== undefined
                ? turnSpan.duration_ms
                : dbRequests.length === 0
                  ? undefined
                  : (() => {
                        const first = dbRequests[0]!;
                        const end = Math.max(...dbRequests.map((request) => request.at + (request.durationMs ?? 0)));
                        const duration = end - first.at;
                        return duration > 0 ? duration : undefined;
                    })();
        // 用户发言补在最前面（u98）：它不是 span，来自对话条目（human 的 chat）。
        // 读不到（老轮次没有 / 人没说话）就不给这一行 —— 少一行比编一句好。
        const prompt = prompts?.[turnId];
        if (prompt !== undefined && prompt.trim() !== '') {
            rows.unshift({
                kind: 'user',
                title: '用户发言',
                subtitle: prompt.replace(/\s+/g, ' ').trim(),
                at,
                failed: false,
                metrics: [],
                attrs: {},
            });
        }
        turns.push({
            turnId,
            at,
            ...(derivedDuration === undefined ? {} : { durationMs: derivedDuration }),
            failed: turnSpan?.status === 'error' || rows.some((row) => row.failed),
            rows,
        });
    }
    // 新的轮在上面（与对话视图一致：滚到底看最新）
    turns.sort((a, b) => b.at.localeCompare(a.at));
    return turns;
}

/** 种类 → 标签配色（只用语义色，见 DESIGN） */
function tagClassOf(kind: RowKind): string {
    if (kind === 'user') return 'bg-accent text-foreground';
    if (kind === 'request') return 'bg-primary/10 text-primary';
    if (kind === 'tool') return 'bg-amber/10 text-amber';
    if (kind === 'compact') return 'bg-muted text-muted-foreground';
    return 'bg-muted text-foreground';
}

/**
 * 一行点开后的详情（u31）——**分页签看全文**，不只是几个属性。
 *
 * 数据源分工（这是本文件最要紧的一条约束）：
 *   · 「概览」里的指标与属性来自**内存 span** —— 即时，但单条属性预算 4 KB，
 *     system 全文在那里是 `<省略 4196 字节>`；
 *   · 「系统提示词 / 工具 / 输入」的**全文**来自 `/api/traces/inspect`（读落盘 trace，
 *     点开才读）—— 两边字节口径相同，人能对得上账。
 * 分两个源不是没办法，是**故意的**：监控要即时（内存），正文要完整（文件）。
 */
interface InspectMessageView {
    role: string;
    bytes: number;
    content?: string;
    toolCalls?: { name: string; id?: string; arguments?: string }[];
    reasoning?: string;
    preview?: string;
}

interface InspectRequestView {
    at: string;
    bytes: { system: number; tools: number; messages: number; total: number };
    system?: string;
    systemChunks?: { label: string; bytes: number; hash: string }[];
    tools?: { name: string; bytes: number }[];
    messages: InspectMessageView[];
    modelKey?: string;
}

/** 一条消息的变化（与后端 `inspect.ts` 的 `DeltaItem` 同形） */
interface DeltaItemView {
    change: 'added' | 'removed' | 'modified';
    role: string;
    index: number;
    /** 改写 / 删除时，它在上一次请求里是第几条（1 起）：拿旧正文做并排 diff 靠它 */
    prevIndex?: number;
    bytes: number;
    deltaBytes: number;
    preview?: string;
    before?: string;
}

/** system 节 / 工具的名字级变化 */
interface DeltaPartView {
    label: string;
    change: 'added' | 'removed' | 'modified';
    deltaBytes: number;
}

/** 这一步相对上一步的变化（后端算好，命令与界面共用同一句话） */
interface RequestDeltaView {
    index: number;
    comparedTo?: number;
    /** 初始请求（没有上一步）：带上的东西全是「新增」，标题写「初始上下文」 */
    initial?: boolean;
    countDelta: number;
    bytesDelta: number;
    rewritten: boolean;
    alignment: 'hash' | 'position';
    items: DeltaItemView[];
    system: 'same' | 'changed' | 'unknown';
    systemItems?: DeltaPartView[];
    tools: 'same' | 'changed' | 'unknown';
    toolItems?: DeltaPartView[];
    summary: string;
}

interface TurnInspect {
    turnId: string;
    requests: InspectRequestView[];
    /** 与 `requests` 下标对齐（u37）：`deltas[i]` 相对第 i-1 次 */
    deltas?: RequestDeltaView[];
    contentSource: string;
    note?: string;
}

/** 一轮的全文报告：只在该轮第一次点开页签时拉一次 */
function useTurnInspect(turnId: string, enabled: boolean): { data?: TurnInspect; error?: string } {
    const [data, setData] = React.useState<TurnInspect | undefined>(undefined);
    const [error, setError] = React.useState<string | undefined>(undefined);
    React.useEffect(() => {
        if (!enabled || data !== undefined) return;
        let alive = true;
        void (async () => {
            try {
                const res = await fetch(`/api/traces/inspect?turn=${encodeURIComponent(turnId)}`, {
                    headers: { accept: 'application/json' },
                });
                if (!res.ok) {
                    const body = (await res.json().catch(() => ({}))) as { error?: string };
                    throw new Error(body.error ?? `HTTP ${String(res.status)}`);
                }
                const body = (await res.json()) as TurnInspect;
                if (alive) {
                    setData(body);
                    setError(undefined);
                }
            } catch (cause) {
                if (alive) setError(cause instanceof Error ? cause.message : String(cause));
            }
        })();
        return () => {
            alive = false;
        };
    }, [turnId, enabled, data]);
    return { ...(data === undefined ? {} : { data }), ...(error === undefined ? {} : { error }) };
}

/** 等宽正文块（全文用这个，不要用气泡） */
function TextBlock({ text, empty }: { text?: string; empty: string }): React.JSX.Element {
    if (text === undefined || text === '') return <div className="py-1 text-xs text-muted-foreground">{empty}</div>;
    return (
        <pre className="whitespace-pre-wrap break-words py-1 font-mono text-xs leading-relaxed text-foreground">
            {text}
        </pre>
    );
}

/**
 * 属性列表（概览页签）—— 排成 YAML，不再一条条单行。
 *
 * 用户 2026-12-11：「需要格式化为 yaml 形式多行显示，现在是单行；还需要把内部 yaml
 * 字符也接续为整个 yaml 子节点，方便阅读」。原来一行的代价很实在：`gen_ai.system_instructions`
 * 是一段 69KB 的 YAML（diy 的信封），挤成一行只能横向滚，`help:` / `about:` 全看不见。
 */
function AttrList({ attrs }: { attrs: Record<string, unknown> }): React.JSX.Element {
    const yaml = React.useMemo(
        () => yamlOfValue(Object.fromEntries(Object.entries(attrs).filter(([key]) => !key.startsWith('session.')))),
        [attrs],
    );
    return <CodePane text={yaml} empty="（这一步没有属性）" />;
}

/**
 * 页签 id：模型请求共四个平级页签 `概览 / 差异 / 全量 / 输出`（默认差异）。
 * `系统提示词` / `工具` 单开页签**取消**：
 * 「如果系统提示词 / 工具变了，理应在差异 tab 里看到」。system / 工具的全文交给
 * `diy2 traces inspect`，界面上不再重复一份。
 */
type PaneId = 'overview' | 'sections' | 'diff' | 'full' | 'bytes' | 'raw' | 'output' | 'callInput' | 'callOutput';

const PANE_LABEL: Record<PaneId, string> = {
    overview: '概览',
    sections: '分节',
    diff: '差异',
    full: '全量',
    bytes: '体量',
    raw: '原始',
    output: '输出',
    callInput: '入参',
    callOutput: '结果',
};

function panesOf(kind: RowKind): PaneId[] {
    // 2026-12-10 用户：「差异和全量升级到顶部 tab 分开吧，嵌套太占地方」——
    // 原来是「输入」页签里再一排二级切换，多占一行高度；现在四个平级页签。
    if (kind === 'request') return ['overview', 'sections', 'diff', 'full', 'bytes', 'raw', 'output'];
    if (kind === 'tool') return ['overview', 'callInput', 'callOutput'];
    return ['overview'];
}

/**
 * span 上的 system 全文是否被预算截断（`fittedSystemOf` 会留 `…(+N chars)` 尾巴）。
 *
 * 为什么要判：这份全文受 span 属性预算管，44KB 的 system 只能留一段 —— 不标出来的话，
 * 人会把它当成「上游真收到的那一份」。
 */
function isTruncated(text: string): boolean {
    return /…\(\+\d+ chars\)$/.test(text);
}

/** 一段（消息 / system 节 / 工具）共用的变化标记 */
function ChangeTag({ change }: { change: 'added' | 'removed' | 'modified' }): React.JSX.Element {
    const text = change === 'added' ? '新增' : change === 'removed' ? '删除' : '改写';
    const cls =
        change === 'added'
            ? 'bg-primary/10 text-primary'
            : change === 'removed'
              ? 'bg-destructive/10 text-destructive'
              : 'bg-amber/10 text-amber';
    return <span className={`shrink-0 rounded px-1 py-0.5 text-xs ${cls}`}>{text}</span>;
}

/**
 * 取某一步的**正文**：先问内容仓（`/api/traces/content`，##75/##79），再回退旧 raw
 * （`/api/traces/raw`，u49 的整包，已停写，只给历史轮次兜底）。
 *
 * 为什么单独一个接口而不并进 inspect：inspect 是「结构化视图」（来自 span 与会话日志，
 * 正文受预算截断），这两条给的是**正文本身**。体积也差一个数量级，不该一起拉。
 * 拉不到就返回原因（没存 / 已轮转 / 指纹对不上），界面照原话说 —— 不拿截断那份冒充。
 */
interface RawRequestView {
    at: number;
    seq: number;
    url: string;
    method: string;
    bytes: number;
    sha256: string;
    modelKey?: string;
    body: string;
    /** 正文来自哪：内容仓（分段重组）/ 旧 raw（逐字节整包） */
    source?: 'content' | 'raw';
    /** 内容仓返回的 body 是**重组**出来的（不是逐字节原件） */
    reconstructed?: boolean;
}

function useRawRequest(
    turnId: string,
    seq: number | undefined,
    enabled: boolean,
): { data?: RawRequestView; reason?: string } {
    const [data, setData] = React.useState<RawRequestView | undefined>(undefined);
    const [reason, setReason] = React.useState<string | undefined>(undefined);
    React.useEffect(() => {
        if (!enabled || seq === undefined || data !== undefined || reason !== undefined) return;
        let alive = true;
        void (async () => {
            try {
                const query = `turn=${encodeURIComponent(turnId)}&seq=${String(seq)}`;
                // ① 内容仓（新的那一份正文）：命中就直接用
                const contentRes = await fetch(`/api/traces/content?${query}`);
                const content = (await contentRes.json()) as { ok?: boolean; reason?: string } & RawRequestView;
                if (!alive) return;
                if (content.ok === true) {
                    setData({ ...content, source: 'content' });
                    return;
                }
                // ② 回退旧 raw（历史轮次）：两份都没有才报错，理由两条都给出来
                const rawRes = await fetch(`/api/traces/raw?${query}`);
                const raw = (await rawRes.json()) as { ok?: boolean; reason?: string } & RawRequestView;
                if (!alive) return;
                if (raw.ok === true) {
                    setData({ ...raw, source: 'raw' });
                    return;
                }
                setReason(
                    raw.reason === undefined
                        ? (content.reason ?? `HTTP ${String(rawRes.status)}`)
                        : `${raw.reason}（内容仓：${content.reason ?? '没有'}）`,
                );
            } catch (cause) {
                if (alive) setReason(cause instanceof Error ? cause.message : String(cause));
            }
        })();
        return () => {
            alive = false;
        };
    }, [turnId, seq, enabled, data, reason]);
    return { ...(data === undefined ? {} : { data }), ...(reason === undefined ? {} : { reason }) };
}

/**
 * 正文仓里这一轮的**骨架**（`/api/traces/turn`，##79 / u13）：每步的段与字节、
 * system 的 `preamble / help / vars` 三节、以及相对上一步变了哪些段。
 *
 * 为什么不在界面上用 span 的属性：那上面 system 受 4 KB 预算截断（真机 57902 B 只剩 3984 B），
 * 而「这一轮到底发了什么」要看的就是全文的体量与变化。
 */
interface TurnContentChunk {
    label: string;
    bytes: number;
    sha: string;
}

interface TurnContentSegment {
    role: string;
    label?: string;
    sha: string;
    bytes: number;
    chunks?: TurnContentChunk[];
}

interface TurnContentStep {
    seq: number;
    at: string;
    model?: string;
    segments: TurnContentSegment[];
    diffFromPrev?: { role: string; label?: string; change: 'added' | 'changed' | 'removed' }[];
}

interface TurnContentView {
    turnId: string;
    source: 'content' | 'none';
    note?: string;
    steps: TurnContentStep[];
}

function useTurnContent(turnId: string, enabled: boolean): { data?: TurnContentView; reason?: string } {
    const [data, setData] = React.useState<TurnContentView | undefined>(undefined);
    const [reason, setReason] = React.useState<string | undefined>(undefined);
    React.useEffect(() => {
        if (!enabled || data !== undefined || reason !== undefined) return;
        let alive = true;
        void (async () => {
            try {
                const res = await fetch(`/api/traces/turn?turn=${encodeURIComponent(turnId)}`);
                const body = (await res.json()) as TurnContentView & { error?: string };
                if (!alive) return;
                if (res.ok && Array.isArray(body.steps)) setData(body);
                else setReason(body.error ?? body.note ?? `HTTP ${String(res.status)}`);
            } catch (cause) {
                if (alive) setReason(cause instanceof Error ? cause.message : String(cause));
            }
        })();
        return () => {
            alive = false;
        };
    }, [turnId, enabled, data, reason]);
    return { ...(data === undefined ? {} : { data }), ...(reason === undefined ? {} : { reason }) };
}

const humanBytes = (bytes: number): string =>
    bytes >= 1024 * 1024
        ? `${(bytes / 1024 / 1024).toFixed(1)} MB`
        : bytes >= 1024
          ? `${(bytes / 1024).toFixed(1)} KB`
          : `${String(bytes)} B`;

/**
 * 「分节」页签：这一轮每一步的段与 system 三节。
 *
 * 真机要看的是两件事 —— **哪一节在膨胀**（vars 占 77% 就是从这个面板看出来的）与
 * **这一步变了没**（按 sha 比，不是逐字 diff），所以两样都排在同一行里。
 */
function TurnSections({ turnId, seq }: { turnId: string; seq?: number }): React.JSX.Element {
    const { data, reason } = useTurnContent(turnId, true);
    if (reason !== undefined) return <div className="py-1 text-xs text-muted-foreground">{reason}</div>;
    if (data === undefined) return <div className="py-1 text-xs text-muted-foreground">读取中…</div>;
    if (data.source === 'none') {
        return (
            <div className="py-1 text-xs text-muted-foreground">
                {data.note ?? '正文仓里没有这一轮'}
                <p className="mt-1 text-xs opacity-70">
                    正文仓只存 ##75 之后写进来的请求；更早的轮次看「差异 / 全量」（来自 trace，正文受 4 KB 预算截断）
                </p>
            </div>
        );
    }
    return (
        <div className="flex flex-col gap-3">
            {data.steps.map((step) => {
                const total = step.segments.reduce((sum, segment) => sum + segment.bytes, 0);
                const changes = (step.diffFromPrev ?? []).map((change) => {
                    const name = change.label ?? change.role;
                    const verb = change.change === 'added' ? '新增' : change.change === 'removed' ? '没了' : '变了';
                    return `${name} ${verb}`;
                });
                return (
                    <div key={step.seq} className={step.seq === seq ? 'rounded-md bg-muted/40 p-2' : 'p-2'}>
                        <div className="flex flex-wrap items-baseline gap-x-2 text-xs">
                            <span className="font-medium tabular-nums">step {step.seq}</span>
                            {step.model === undefined ? null : (
                                <span className="text-muted-foreground">{step.model}</span>
                            )}
                            <span className="tabular-nums">{humanBytes(total)}</span>
                            <span className="text-muted-foreground">
                                {changes.length === 0 ? '与上一步一样' : `与上一步：${changes.join('、')}`}
                            </span>
                        </div>
                        <div className="mt-1 flex flex-col gap-0.5">
                            {step.segments.map((segment) => (
                                <div key={segment.sha} className="flex flex-col gap-0.5">
                                    <div className="flex items-baseline gap-2 text-xs">
                                        <span className="w-32 shrink-0 truncate text-muted-foreground">
                                            {segment.label === undefined
                                                ? segment.role
                                                : `${segment.role}:${segment.label}`}
                                        </span>
                                        <span className="tabular-nums">{humanBytes(segment.bytes)}</span>
                                        <span className="truncate font-mono text-xs opacity-60">
                                            {segment.sha.slice(0, 12)}
                                        </span>
                                    </div>
                                    {(segment.chunks ?? []).map((chunk) => (
                                        <div key={chunk.label} className="flex items-baseline gap-2 pl-4 text-xs">
                                            <span className="w-28 shrink-0 text-muted-foreground">{chunk.label}</span>
                                            <span className="tabular-nums">{humanBytes(chunk.bytes)}</span>
                                            <span className="truncate font-mono text-xs opacity-60">
                                                {chunk.sha}
                                            </span>
                                        </div>
                                    ))}
                                </div>
                            ))}
                        </div>
                    </div>
                );
            })}
        </div>
    );
}

/** 一条消息的正文（内容开时是全文；关着只剩 80 字 preview —— 那时由调用方明说） */
function messageTextOf(message: InspectMessageView | undefined): string {
    if (message === undefined) return '';
    const pieces: string[] = [];
    if (message.content !== undefined && message.content !== '') pieces.push(message.content);
    for (const call of message.toolCalls ?? []) pieces.push(`→ ${call.name}(${call.arguments ?? ''})`);
    if (message.reasoning !== undefined && message.reasoning !== '') pieces.push(`💭 ${message.reasoning}`);
    return pieces.length === 0 ? (message.preview ?? '') : pieces.join('\n');
}

/** 这次请求的正文有没有捕到（没捕到就说清，别把 80 字 preview 当全文） */
function contentNoteOf(detail: InspectRequestView | undefined): string | undefined {
    if (detail === undefined) return undefined;
    const hasContent = detail.messages.some((message) => message.content !== undefined && message.content !== '');
    if (hasContent) return undefined;
    // 不再甩锅给 `DIY2_OTEL_CONTENT`（u99）：捕获是恒开的，正文在正文仓里；没有只能是「当时没这一份」
    return '这一步没有正文：正文仓（`~/.diy2/content/`）里没有这一轮、会话日志也没存 —— 可能早于正文仓（##75，2026-12-12）上线，或已按保留期清掉。下面只有 80 字 preview，做不了逐行 diff。';
}

/** 一条消息的变化：改写 → 左右并排 diff；新增 / 删除 → 单侧正文 */
function MessageDelta({
    item,
    detail,
    previous,
}: {
    item: DeltaItemView;
    detail: InspectRequestView | undefined;
    previous: InspectRequestView | undefined;
}): React.JSX.Element {
    const next = item.change === 'removed' ? undefined : detail?.messages[item.index - 1];
    const oldOne = item.prevIndex === undefined ? undefined : previous?.messages[item.prevIndex - 1];
    const after = messageTextOf(next);
    const before = messageTextOf(oldOne);
    const canDiff = item.change === 'modified' && before !== '' && after !== '';
    return (
        <div className="rounded-md border border-border/60 p-2">
            <div className="flex flex-wrap items-center gap-2 pb-1 text-xs">
                <ChangeTag change={item.change} />
                <span className="rounded bg-muted px-1 py-0.5 font-medium text-foreground">{item.role}</span>
                <span className="tabular-nums text-muted-foreground">#{String(item.index)}</span>
                {item.prevIndex === undefined ? null : (
                    <span className="tabular-nums text-muted-foreground">旧 #{String(item.prevIndex)}</span>
                )}
                {item.change === 'modified' ? <span className="text-muted-foreground">左旧 / 右新</span> : null}
            </div>
            {canDiff ? (
                <SideBySideDiff before={before} after={after} height="max-h-96" />
            ) : (
                <CodePane
                    text={after === '' ? before : after}
                    empty="（这一条没有正文可看，只有 preview）"
                    height="max-h-96"
                />
            )}
        </div>
    );
}

/**
 * 「差异」页签：这一步相对上一步变了什么（u38）。
 *
 * 数据是服务端算好的（`inspect.deltas`）—— 命令 `diy2 traces inspect` 用的是同一份，
 * 所以「行上写 +2 条、点开写 +3 条」这种事不会发生。
 *
 * 2026-12-10 用户：正文要用编辑器的质感、字节数从这里拿走（挪去「体量」页签）。
 */
function DeltaBody({
    delta,
    detail,
    previous,
}: {
    delta?: RequestDeltaView;
    detail?: InspectRequestView;
    previous?: InspectRequestView;
}): React.JSX.Element {
    if (delta === undefined) {
        return (
            <div className="py-1 text-xs text-muted-foreground">
                拿不到这一步的增量（旧数据 / 落盘已轮转）。切「全量」可以看这次发出去的消息。
            </div>
        );
    }
    if (delta.initial === true) return <InitialContext delta={delta} detail={detail} />;
    if (delta.comparedTo === undefined) {
        return <div className="py-1 text-xs text-muted-foreground">首个请求：没有上一步可比。</div>;
    }
    const added = delta.items.filter((item) => item.change === 'added').length;
    const removed = delta.items.filter((item) => item.change === 'removed').length;
    const modified = delta.items.filter((item) => item.change === 'modified').length;
    const note = contentNoteOf(detail);
    return (
        <div className="space-y-2">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs">
                <span>
                    相对第 {String(delta.comparedTo)} 次：
                    <span className="ml-1 font-medium text-foreground">新增 {String(added)}</span>
                    <span className="ml-2 font-medium text-foreground">改写 {String(modified)}</span>
                    <span className="ml-2 font-medium text-foreground">删除 {String(removed)}</span>
                </span>
                <span className="text-muted-foreground">{delta.summary}</span>
            </div>
            {delta.rewritten ? (
                <div className="text-xs text-muted-foreground">
                    历史被整体重写（压缩之后），逐条对齐不可靠 —— 只给计数。
                </div>
            ) : null}
            {delta.alignment === 'position' ? (
                <div className="text-xs text-muted-foreground">
                    按位置对齐：这一轮缺逐条指纹，改写与错位可能分不清。
                </div>
            ) : null}
            {note === undefined ? null : <div className="text-xs text-amber">{note}</div>}
            {delta.items.map((item) => (
                <MessageDelta
                    key={`${item.change}-${String(item.index)}`}
                    item={item}
                    detail={detail}
                    previous={previous}
                />
            ))}
            {(delta.systemItems ?? []).length === 0 ? null : (
                <div className="space-y-0.5">
                    <div className="text-xs text-muted-foreground">system 变了的地方</div>
                    {(delta.systemItems ?? []).map((part) => (
                        <div key={`sys-${part.label}-${part.change}`} className="flex items-center gap-2 text-xs">
                            <ChangeTag change={part.change} />
                            <span className="min-w-0 truncate text-foreground">{part.label}</span>
                        </div>
                    ))}
                </div>
            )}
            {(delta.toolItems ?? []).length === 0 ? null : (
                <div className="space-y-0.5">
                    <div className="text-xs text-muted-foreground">工具变了的地方</div>
                    {(delta.toolItems ?? []).map((part) => (
                        <div key={`tool-${part.label}-${part.change}`} className="flex items-center gap-2 text-xs">
                            <ChangeTag change={part.change} />
                            <span className="min-w-0 truncate font-mono text-foreground">{part.label}</span>
                        </div>
                    ))}
                </div>
            )}
            {delta.items.length === 0 && !delta.rewritten ? (
                <div className="text-xs text-muted-foreground">
                    {delta.countDelta === 0 && delta.bytesDelta === 0
                        ? '消息没变（变了的是 system / 工具，见上面）。'
                        : // 条数 / 字节变了却列不出哪几条 —— 那是缺正文或指纹，不是「没变」（u99：真机上写过 +3 条 · +8.1KB 却同屏说「消息没变」）
                          `逐条变化算不出来（缺正文 / 指纹）—— 只知条数 ${delta.countDelta > 0 ? '+' : ''}${String(delta.countDelta)}、字节 ${delta.bytesDelta > 0 ? '+' : ''}${String(delta.bytesDelta)}B，不能说成「没变」。`}
                </div>
            ) : null}
        </div>
    );
}

/**
 * 初始请求：这一轮**开工时带了什么**（system / 工具 / 首条输入）。
 *
 * 2026-12-10 用户：「第一行为啥是空的，第一行应该是有系统提示词」。
 * 现在 system 用编辑器的样子铺开（可折叠），字节数不在这一页 —— 它去「体量」页签。
 */
function InitialContext({
    delta,
    detail,
}: {
    delta: RequestDeltaView;
    detail?: InspectRequestView;
}): React.JSX.Element {
    const [showSystem, setShowSystem] = React.useState(false);
    return (
        <div className="space-y-2">
            <div className="text-xs">
                <span className="font-medium text-foreground">初始上下文</span>
                {/* 这里只报「有什么」，字节数全在「体量」页签（用户 2026-12-10：
                    正文区只讲内容） */}
                <span className="ml-2 text-muted-foreground">
                    system {String((delta.systemItems ?? []).length)} 节 · 工具 {String((delta.toolItems ?? []).length)}{' '}
                    个 · {String(delta.items.length)} 条输入消息
                </span>
            </div>
            {(delta.systemItems ?? []).length === 0 ? null : (
                <div className="space-y-1">
                    {/* 折叠时只留这一行「system 上下文」（用户 2026-12-10：别在框外铺节名）；
                        内容全在展开后的代码框里，框下再补一句节数 / 是否被截断 */}
                    <FoldHeader open={showSystem} onToggle={() => setShowSystem((value) => !value)}>
                        system 上下文
                    </FoldHeader>
                    {showSystem ? (
                        <>
                            <CodePane
                                text={detail?.system}
                                empty="拿不到 system 全文：正文开关关着，或 trace 文件已轮转（`diy2 traces inspect` 也是同一份）"
                                height="max-h-96"
                            />
                            <div className="text-xs text-muted-foreground">
                                {String((delta.systemItems ?? []).length)} 节
                                {detail?.system === undefined
                                    ? ''
                                    : isTruncated(detail.system)
                                      ? '；全文在 span 上被截断（末尾 …(+N chars)），完整那份用 `diy2 traces inspect`'
                                      : ''}
                            </div>
                        </>
                    ) : null}
                </div>
            )}
            {(delta.toolItems ?? []).length === 0 ? null : (
                <div className="space-y-1">
                    <div className="text-xs text-muted-foreground">
                        工具（{String((delta.toolItems ?? []).length)} 个）
                    </div>
                    <div className="flex flex-wrap gap-x-3 gap-y-0.5 pl-4 font-mono text-xs text-foreground">
                        {(delta.toolItems ?? []).map((part) => (
                            <span key={part.label}>{part.label}</span>
                        ))}
                    </div>
                </div>
            )}
            <div className="space-y-1">
                <div className="text-xs text-muted-foreground">输入消息（{String(delta.items.length)} 条）</div>
                {delta.items.map((item) => (
                    <div
                        key={`${item.change}-${String(item.index)}`}
                        className="rounded-md border border-border/60 p-2"
                    >
                        <div className="flex items-center gap-2 pb-1 text-xs">
                            <span className="rounded bg-muted px-1 py-0.5 font-medium text-foreground">
                                {item.role}
                            </span>
                            <span className="tabular-nums text-muted-foreground">#{String(item.index)}</span>
                        </div>
                        <CodePane
                            text={messageTextOf(detail?.messages[item.index - 1])}
                            empty="（这条没有正文可看，只有 preview）"
                            height="max-h-64"
                        />
                    </div>
                ))}
            </div>
        </div>
    );
}

/** 「全量」主体：这次实际发出去的全部消息（正文用编辑器的样子铺开） */
function FullInputBody({ detail }: { detail: InspectRequestView }): React.JSX.Element {
    if (detail.messages.length === 0) {
        return <div className="py-1 text-xs text-muted-foreground">（这一次没有输入消息）</div>;
    }
    const note = contentNoteOf(detail);
    return (
        <div className="space-y-2">
            {note === undefined ? null : <div className="text-xs text-amber">{note}</div>}
            {detail.messages.map((message, index) => (
                <div key={`${message.role}-${String(index)}`} className="rounded-md border border-border/60 p-2">
                    <div className="flex items-center gap-2 pb-1 text-xs">
                        <span className="rounded bg-muted px-1 py-0.5 font-medium text-foreground">{message.role}</span>
                        <span className="tabular-nums text-muted-foreground">#{String(index + 1)}</span>
                        {message.content === undefined || message.content === '' ? (
                            <span className="text-muted-foreground">只有 preview</span>
                        ) : null}
                    </div>
                    <CodePane text={messageTextOf(message)} empty="（这一条没有正文可看）" height="max-h-72" />
                </div>
            ))}
        </div>
    );
}

/** 一段的大小（占比条 + 数字），「体量」页签用 */
function SegmentRow({ label, bytes, total }: { label: string; bytes: number; total: number }): React.JSX.Element {
    const share = total === 0 ? 0 : Math.round((bytes / total) * 100);
    return (
        <div className="flex items-center gap-2 text-xs">
            <span className="w-20 shrink-0 text-muted-foreground">{label}</span>
            <span className="h-1.5 flex-1 overflow-hidden rounded-full bg-muted">
                <span className="block h-full rounded-full bg-primary/60" style={{ width: `${String(share)}%` }} />
            </span>
            <span className="w-14 shrink-0 text-right tabular-nums text-foreground">{kb(bytes)}</span>
            <span className="w-10 shrink-0 text-right tabular-nums text-muted-foreground">{String(share)}%</span>
        </div>
    );
}

/**
 * 「体量」页签（u45）：字节数**只在这里**看。
 *
 * 用户 2026-12-10：「其中的字节数统计去掉，字节数应该放到其他 tab 里单独统计，
 * 我需要观测文本内容」—— 差异 / 初始上下文那一列 `37.2KB / 460B` 把正文挤没了。
 */
function BytesBody({ detail }: { detail: InspectRequestView }): React.JSX.Element {
    const total = detail.bytes.total;
    return (
        <div className="space-y-3">
            <div className="space-y-1">
                <div className="text-xs text-muted-foreground">三段（合计 {kb(total)}）</div>
                <SegmentRow label="system" bytes={detail.bytes.system} total={total} />
                <SegmentRow label="tools" bytes={detail.bytes.tools} total={total} />
                <SegmentRow label="messages" bytes={detail.bytes.messages} total={total} />
            </div>
            {detail.systemChunks === undefined ? null : (
                <div className="space-y-0.5">
                    <div className="text-xs text-muted-foreground">
                        system 分节（{String(detail.systemChunks.length)} 节）
                    </div>
                    {detail.systemChunks.map((chunk) => (
                        <div key={chunk.hash} className="flex gap-2 text-xs">
                            <span className="w-14 shrink-0 text-right tabular-nums text-foreground">
                                {kb(chunk.bytes)}
                            </span>
                            <span className="min-w-0 truncate text-muted-foreground">{chunk.label}</span>
                        </div>
                    ))}
                </div>
            )}
            <div className="space-y-0.5">
                <div className="text-xs text-muted-foreground">工具（{String((detail.tools ?? []).length)} 个）</div>
                {(detail.tools ?? []).map((tool) => (
                    <div key={tool.name} className="flex gap-2 text-xs">
                        <span className="w-14 shrink-0 text-right tabular-nums text-foreground">{kb(tool.bytes)}</span>
                        <span className="min-w-0 truncate font-mono text-muted-foreground">{tool.name}</span>
                    </div>
                ))}
            </div>
            <div className="space-y-0.5">
                <div className="text-xs text-muted-foreground">消息（{String(detail.messages.length)} 条）</div>
                {detail.messages.map((message, index) => (
                    <div key={`${message.role}-${String(index)}`} className="flex gap-2 text-xs">
                        <span className="w-14 shrink-0 text-right tabular-nums text-foreground">
                            {kb(message.bytes)}
                        </span>
                        <span className="w-8 shrink-0 tabular-nums text-muted-foreground">#{String(index + 1)}</span>
                        <span className="min-w-0 truncate text-muted-foreground">{message.role}</span>
                    </div>
                ))}
            </div>
        </div>
    );
}

/** 一行：点开看全部属性 / 全文 */
/**
 * 右侧详情面板：被选中那一步的全部内容。
 *
 * 2026-12-10 用户：「不是 demo 里的左右结构」—— 原来是行内展开、整列堆叠，
 * 现在左边只放账本（点行 = 选中），右边是这个面板。
 */
/**
 * 「这段真的发出去了吗」—— 原件里的 system 对 本机记录里的 system（u49，用户 2026-12-10）。
 *
 * 为什么值得单独一行：本机显示的那份来自会话日志（我们自己写的），原件来自上游收到的字节。
 * 两者一旦不同，说明「界面给你看的东西≠实际发出去的东西」，那这台视图就白做了。
 */
function SystemReconcile({
    rawSystem,
    localSystem,
}: {
    rawSystem: string | undefined;
    localSystem: string | undefined;
}): React.JSX.Element {
    const [open, setOpen] = React.useState(false);
    const verdict = reconcileSystem(rawSystem, localSystem);
    if (verdict.kind === 'no-local') {
        return (
            <div className="rounded border border-border/60 px-2 py-1 text-xs text-muted-foreground">
                本机没存 system 正文（这一轮内容捕获关着）—— 只能看原件，无从逐字对账。
            </div>
        );
    }
    if (verdict.kind === 'no-raw') {
        return (
            <div className="rounded border border-amber-500/40 px-2 py-1 text-xs text-amber-600">
                请求里没有 system 消息，本机却记了 {kb(verdict.localBytes)} —— 两边口径不同，值得查。
            </div>
        );
    }
    if (verdict.kind === 'same') {
        return (
            <div className="rounded border border-border/60 px-2 py-1 text-xs text-muted-foreground">
                system 上下文与本机记录逐字一致（{kb(verdict.bytes)} · {verdict.lines} 行）
            </div>
        );
    }
    if (verdict.kind === 'truncated') {
        // 本机那份是被预算截断的（span 上每请求 4KB 级）：不是「另一段文本」，别当不一致喊
        return (
            <div className="rounded border border-amber-500/40 px-2 py-1 text-xs text-amber-600">
                本机显示的是截断版：{kb(verdict.localBytes)} / {verdict.localLines} 行，请求原件是{' '}
                {kb(verdict.rawBytes)} / {verdict.rawLines} 行 —— 以原件为准。
            </div>
        );
    }
    return (
        <div className="space-y-1">
            <div className="rounded border border-amber-500/40 px-2 py-1 text-xs text-amber-600">
                与本机记录不一致：本地 {kb(verdict.localBytes)} / 请求 {kb(verdict.rawBytes)}，第{' '}
                {verdict.firstLine} 行起不同{' '}
                <button
                    type="button"
                    className="ml-1 underline underline-offset-2"
                    onClick={() => {
                        setOpen((value) => !value);
                    }}
                >
                    {open ? '收起' : '看并排'}
                </button>
            </div>
            {!open || rawSystem === undefined || localSystem === undefined ? null : (
                <SideBySideDiff before={localSystem} after={rawSystem} height="max-h-96" />
            )}
        </div>
    );
}

function RowDetail({ row, turnId }: { row: LedgerRow; turnId: string }): React.JSX.Element {
    const panes = panesOf(row.kind);
    // 首屏「差异」（用户 2026-12-10）：选中一个模型请求就该直接看到「比上一步多了什么」
    const [pane, setPane] = React.useState<PaneId>(row.kind === 'request' ? 'diff' : 'overview');
    // 原始请求怎么读：YAML 形状（缺省，人读）还是逐字节原文（对账 / 复制）
    const [rawView, setRawView] = React.useState<'yaml' | 'json'>('yaml');
    // 只有需要全文的页签才拉 —— 「概览」不该为了一次展开去读几十 MB 文件
    // `raw` 也要 inspect：原件里的 system 要拿本机那份来对账（u49）
    const needsInspect = pane === 'diff' || pane === 'full' || pane === 'bytes' || pane === 'raw';
    const { data, error } = useTurnInspect(turnId, needsInspect && row.kind === 'request');
    const detail = row.requestIndex === undefined ? undefined : data?.requests[row.requestIndex - 1];
    const delta = row.requestIndex === undefined ? undefined : data?.deltas?.[row.requestIndex - 1];
    const raw = useRawRequest(turnId, row.requestIndex, pane === 'raw' && row.kind === 'request');
    // 改写要拿「上一步的那一条」正文做并排 diff，所以上一步的整份请求也要在手上
    const previous =
        row.requestIndex === undefined || row.requestIndex < 2 ? undefined : data?.requests[row.requestIndex - 2];

    const bodyOf = (): React.JSX.Element => {
        if (pane === 'overview') return <AttrList attrs={row.attrs} />;
        if (pane === 'sections') return <TurnSections turnId={turnId} seq={row.requestIndex} />;
        if (pane === 'callInput') {
            return <TextBlock text={str(row.attrs['langfuse.observation.input'])} empty="（没有入参记录）" />;
        }
        if (pane === 'callOutput') {
            return <TextBlock text={str(row.attrs['langfuse.observation.output'])} empty="（没有结果记录）" />;
        }
        if (pane === 'output') {
            // 只调工具的那一步确实没有文本：`finish_reason=tool-calls` 时`output.messages` 是空的。
            // 这时不说「没留下正文」（听起来像丢了），而是说它干了什么 —— 否则人会去查为什么空了。
            const finish = str(row.attrs['diy2.llm.finish_reason']);
            return (
                <TextBlock
                    text={str(row.attrs['gen_ai.output.messages'])}
                    empty={
                        finish === 'tool-calls'
                            ? '这次请求只叫了工具，没有文本输出（看下一行的「工具」或「输入消息」里的 tool_call）'
                            : '（这次请求没留下输出正文）'
                    }
                />
            );
        }
        if (error !== undefined) return <div className="py-1 text-xs text-destructive">{error}</div>;
        if (data === undefined) return <div className="py-1 text-xs text-muted-foreground">读取中…</div>;
        if (detail === undefined) {
            return (
                <div className="py-1 text-xs text-muted-foreground">
                    trace 里没有这一轮的第 {String(row.requestIndex)} 次请求（落盘可能已轮转掉）。
                </div>
            );
        }
        // 两个页签分开（用户 2026-12-10：「差异和全量升级到顶部 tab 分开吧，嵌套太占地方」）
        if (pane === 'diff') return <DeltaBody delta={delta} detail={detail} previous={previous} />;
        if (pane === 'bytes') return <BytesBody detail={detail} />;
        if (pane === 'raw') {
            // 原件：逐字节的请求体。拉不到就说清原因（没存 / 已轮转 / 指纹对不上）
            if (raw.reason !== undefined) return <div className="py-1 text-xs text-muted-foreground">{raw.reason}</div>;
            if (raw.data === undefined) return <div className="py-1 text-xs text-muted-foreground">读取中…</div>;
            const shape = shapeOfRawBody(raw.data.body);
            return (
                <div className="space-y-1.5">
                    <div className="flex flex-wrap items-center gap-x-3 text-xs text-muted-foreground">
                        <span>
                            {raw.data.method} {raw.data.url}
                        </span>
                        <span className="tabular-nums">{kb(raw.data.bytes)}</span>
                        <span className="font-mono">sha256 {raw.data.sha256.slice(0, 12)}…</span>
                        {/* 正文来自哪儿要说清：内容仓那份是**分段重组**的（逐字节原件不再单独保存） */}
                        <span className="text-muted-foreground">
                            {raw.data.source === 'content'
                                ? raw.data.reconstructed === true
                                    ? '内容仓（分段重组）'
                                    : '内容仓'
                                : '旧 raw（逐字节）'}
                        </span>
                        {raw.data.modelKey === undefined ? null : <span>{raw.data.modelKey}</span>}
                        <span>（解压后校验一致）</span>
                    </div>
                    {shape === undefined ? null : (
                        <div className="text-xs text-muted-foreground">
                            请求里：system {kb(bytesOf(shape.system ?? ''))} · 消息 {shape.messages}{' '}
                            条 · 工具 {shape.tools} 个
                        </div>
                    )}
                    <SystemReconcile rawSystem={shape?.system} localSystem={detail?.system} />
                    <div className="flex items-center gap-1 text-xs">
                        {(['yaml', 'json'] as const).map((view) => (
                            <button
                                key={view}
                                type="button"
                                onClick={() => {
                                    setRawView(view);
                                }}
                                className={
                                    rawView === view
                                        ? 'rounded border border-border px-1.5 py-0.5 text-foreground'
                                        : 'rounded border border-transparent px-1.5 py-0.5 text-muted-foreground hover:text-foreground'
                                }
                            >
                                {view === 'yaml' ? 'YAML' : '原文'}
                            </button>
                        ))}
                        <span className="text-muted-foreground">
                            {rawView === 'yaml' ? '（按 YAML 展开；内部 YAML 接成子节点，不回写原件）' : '（逐字节，对账 / 复制用）'}
                        </span>
                    </div>
                    <CodePane
                        text={rawView === 'yaml' ? yamlOfRawBody(raw.data.body) : raw.data.body}
                        empty="（请求体是空的）"
                        height="max-h-96"
                    />
                </div>
            );
        }
        return <FullInputBody detail={detail} />;
    };

    return (
        <div className="flex h-full min-h-0 flex-col">
            {/* 抽屉右上角有关闭按钮（Sheet 自带），标题行让出那 40px，否则耗时会压在 X 下面 */}
            <div className="border-b border-border py-2 pr-12 pl-3">
                <div className="flex items-center gap-2 text-xs">
                    <span className={`shrink-0 rounded px-1 py-0.5 ${tagClassOf(row.kind)}`}>{row.title}</span>
                    {row.subtitle === undefined ? null : (
                        <span className="min-w-0 truncate text-muted-foreground">{row.subtitle}</span>
                    )}
                    <span className="ml-auto shrink-0 tabular-nums text-muted-foreground">{ms(row.durationMs)}</span>
                    {row.failed ? <span className="shrink-0 text-destructive">失败</span> : null}
                </div>
                {row.metrics.length > 0 ? (
                    <div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-xs tabular-nums text-foreground">
                        {row.metrics.map((metric) => (
                            <span key={metric.key}>
                                <span className="opacity-60">{metric.key} </span>
                                {metric.text}
                            </span>
                        ))}
                    </div>
                ) : null}
                {row.deltaBadge === undefined ? null : (
                    <div className="mt-1 min-w-0 truncate text-xs text-muted-foreground">
                        <span className="opacity-60">较上一步 </span>
                        {row.deltaBadge}
                    </div>
                )}
            </div>
            {panes.length > 1 ? (
                <div className="flex gap-1 border-b border-border/60 px-3 py-1">
                    {panes.map((id) => (
                        <button
                            key={id}
                            type="button"
                            onClick={() => setPane(id)}
                            className={`rounded px-1.5 py-0.5 text-xs ${
                                pane === id
                                    ? 'bg-accent text-foreground'
                                    : 'text-muted-foreground hover:text-foreground'
                            }`}
                        >
                            {PANE_LABEL[id]}
                        </button>
                    ))}
                </div>
            ) : null}
            <div className="min-h-0 flex-1 overflow-auto px-3 py-2">{bodyOf()}</div>
        </div>
    );
}

/**
 * 左侧账本里的一行：**点它只负责选中**，不再就地展开。
 *
 * 选中态用 `bg-accent`（语义色，见 DESIGN）；增量徽标留在行上 ——
 * 人不用点开也能看出「这一轮为什么变大」。
 */
/**
 * 表格的一行：**哪一轮的第几步**。
 *
 * `turns` 是「新→旧」（与对话视图一致：最新在上），但表格按发生顺序读才是时间线，
 * 所以摊平时倒过来 —— 轮号仍按「最老的是第 1 轮」算，免得翻个顺序就把编号改掉。
 */
export interface LedgerEntry {
    turnId: string;
    /** 第几轮（1 起，最老的轮是 1） */
    turnNumber: number;
    turnDurationMs?: number;
    /**
     * 第几步（**这一轮里的第几次模型调用**，1 起）。
     *
     * 为什么从行序推、不读属性：步号只落在 `diy2.step` 那根 span 上，而账本不展示 step 行
     * （它只是循环刻度）。一次「步」= 一次模型请求 + 它引发的工具调用 —— 正好是行序里
     * 「请求出现就 +1」的语义，不需要额外的 join。
     */
    stepNumber?: number;
    /** 这一行在它自己那一轮里的下标（与 `LedgerTurn.rows` 同一套，供 `RowDetail` 定位） */
    rowIndex: number;
    row: LedgerRow;
}

/** 行的稳定键：轮 + 行下标（跨排序不变，抽屉与焦点还原都靠它） */
export function keyOfEntry(entry: LedgerEntry): string {
    return `${entry.turnId}#${String(entry.rowIndex)}`;
}

/** 轮（新→旧）→ 表格行（老→新，轮内按发生顺序） */
export function ledgerEntriesOf(turns: readonly LedgerTurn[]): LedgerEntry[] {
    const entries: LedgerEntry[] = [];
    // `turns` 是「新→旧」（与对话视图一致），表格是时间线，所以**倒着摊**
    const chronological = [...turns].reverse();
    for (const [index, turn] of chronological.entries()) {
        const turnNumber = index + 1; // 最老的轮 = 第 1 轮
        // 步号在轮内递进：**请求行自己开一步**，它之后的工具 / 压缩都算这一步的（见 `stepNumber` 说明）。
        // 轮首那条压缩还没进任何一步 → 不给序号（界面显示 `—`），比硬凑一个 0 诚实。
        let step = 0;
        turn.rows.forEach((row, rowIndex) => {
            if (row.kind === 'request') step += 1;
            entries.push({
                turnId: turn.turnId,
                turnNumber,
                ...(step === 0 ? {} : { stepNumber: step }),
                ...(turn.durationMs === undefined ? {} : { turnDurationMs: turn.durationMs }),
                rowIndex,
                row,
            });
        });
    }
    return entries;
}

/** 可排序的列。`at` 是缺省列（原来账本就是时间序，换成表不该把阅读顺序也换掉） */
export type LedgerSortKey =
    | 'at'
    | 'turn'
    | 'step'
    | 'duration'
    | 'turnDuration'
    | 'input'
    | 'output'
    | 'cost'
    | 'ttfb'
    | 'bytes';

export interface LedgerSort {
    readonly key: LedgerSortKey;
    readonly desc: boolean;
}

/**
 * 这一行在某一列上的值。`null` = 这一行没有这个数（工具行没有 token / 花费）——
 * **缺值永远排最后**，不装成 0：装成 0 的话它会在「按耗时升序」时混进最快那一头，
 * 而它压根不是一次模型调用。
 */
function sortValueOf(entry: LedgerEntry, key: LedgerSortKey): number | null {
    const attrs = entry.row.attrs;
    if (key === 'at') {
        const at = Date.parse(entry.row.at);
        return Number.isNaN(at) ? null : at;
    }
    if (key === 'turn') return entry.turnNumber;
    if (key === 'step') return entry.stepNumber ?? null;
    if (key === 'duration') return entry.row.durationMs ?? null;
    // 轮耗时 = 这一轮的总时长（同一轮每行都一样）：它和「耗时」是两件事，各自可排
    if (key === 'turnDuration') return entry.turnDurationMs ?? null;
    if (key === 'input') return num(attrs['gen_ai.usage.input_tokens']) ?? null;
    if (key === 'output') return num(attrs['gen_ai.usage.output_tokens']) ?? null;
    if (key === 'cost') return num(attrs['gen_ai.usage.cost']) ?? null;
    if (key === 'ttfb') return num(attrs['diy2.llm.ttfb_ms']) ?? null;
    // 体量 = 三段之和：只按 messages 排会漏掉「工具定义突然变大」这种膨胀（真机上 tools 有 32KB）
    const parts = ['diy2.request.system_bytes', 'diy2.request.tools_bytes', 'diy2.request.messages_bytes']
        .map((name) => num(attrs[name]))
        .filter((value): value is number => value !== undefined);
    return parts.length === 0 ? null : parts.reduce((sum, value) => sum + value, 0);
}

/**
 * 排序：按列值排，**同值保持原来的发生顺序**（稳定排序）。
 *
 * 稳定性不是细节：按「耗时」排会有好几行都是 `-1`（工具行没有 token），
 * 不稳定的话每次重排它们都乱跳，看起来像数据在变。
 */
export function sortLedgerEntries(entries: readonly LedgerEntry[], sort: LedgerSort): LedgerEntry[] {
    return entries
        .map((entry, index) => ({ entry, index }))
        .sort((a, b) => {
            const left = sortValueOf(a.entry, sort.key);
            const right = sortValueOf(b.entry, sort.key);
            // 缺值永远最后（不随方向翻）
            if (left === null || right === null) {
                if (left === right) return a.index - b.index;
                return left === null ? 1 : -1;
            }
            if (left !== right) return sort.desc ? right - left : left - right;
            return a.index - b.index;
        })
        .map((item) => item.entry);
}

/** 行的类型的人话名（过滤 chip 与图例共用一份，别各写一套） */
export const ROW_KIND_LABEL: Record<RowKind, string> = {
    turn: '轮头',
    // 用户发言不是 span（e98）：从正文仓读第 1 步的第一条 user 消息，读不到就不给这一行
    user: '用户发言',
    request: '模型请求',
    tool: '工具',
    compact: '压缩',
};

/** chip 的顺序 = 发生频率从高到低（人最常想只看模型请求） */
const KIND_ORDER: readonly RowKind[] = ['request', 'tool', 'user', 'compact', 'turn'];

/**
 * 按行类型过滤（u92，用户 2026-12-12：「可以勾选多种事件类型，比如压缩和模型请求，
 * 这样可以只关注模型请求」）。
 *
 * 语义说清楚：
 *   · `kinds` 为空 = **不筛**（全显示）—— 空集不是「全都不要」，否则第一次点掉唯一的
 *     chip 就会得到一张空表，看起来像坏了；
 *   · 只藏行，**不动轮号与步号**：它们是这一轮/这一步在真实现场里的编号，筛一下就重排会撒谎；
 *   · 过滤是纯函数，排序在外面：先筛后排、先排后筛结果相同（筛不动顺序）。
 */
export function filterEntriesByKind(
    entries: readonly LedgerEntry[],
    kinds: readonly RowKind[],
): LedgerEntry[] {
    if (kinds.length === 0) return [...entries];
    return entries.filter((entry) => kinds.includes(entry.row.kind));
}

/** 这批数据里实际出现过的类型（没有压缩就别给一枚永远空的 chip） */
export function kindsOf(entries: readonly LedgerEntry[]): RowKind[] {
    const seen = new Set(entries.map((entry) => entry.row.kind));
    return KIND_ORDER.filter((kind) => seen.has(kind));
}

/**
 * 类型多选 chip（受控）。
 *
 * 用 `Button` + `aria-pressed` 而不是 ToggleGroup：这里是「筛选项」，语义是按下/没按下，
 * 读屏要能说出当前状态；视觉上按下 = `default`，没按 = `ghost`。
 */
export function KindFilter({
    available,
    active,
    onChange,
}: {
    available: readonly RowKind[];
    active: readonly RowKind[];
    onChange: (next: readonly RowKind[]) => void;
}): React.JSX.Element | null {
    if (available.length === 0) return null;
    const toggle = (kind: RowKind): void => {
        // 空集 = 不过滤：所以「从全显示开始点第一个」= 只留它，而不是把它也关掉
        if (active.length === 0) {
            onChange(available.filter((item) => item !== kind));
            return;
        }
        const next = active.includes(kind) ? active.filter((item) => item !== kind) : [...active, kind];
        // 全点掉了 = 回到「不筛」（否则是一张空表）
        onChange(next.length === 0 || next.length === available.length ? [] : next);
    };
    return (
        <div className="flex flex-wrap items-center gap-1">
            {available.map((kind) => {
                const on = active.length === 0 || active.includes(kind);
                return (
                    <Button
                        key={kind}
                        type="button"
                        size="sm"
                        variant={on ? 'secondary' : 'ghost'}
                        aria-pressed={on}
                        className="h-6 px-2 text-xs"
                        onClick={() => {
                            toggle(kind);
                        }}
                    >
                        {ROW_KIND_LABEL[kind]}
                    </Button>
                );
            })}
        </div>
    );
}

/** 点同一行第二次 = 关（用户 2026-12-11：「点击一下弹出，再点一下消失」） */
export function nextSelection(current: string | null, key: string): string | null {
    return current === key ? null : key;
}

/**
 * 表的一列。
 *
 * **不再按容器宽隐列**（用户 2026-12-12：「宽了就左右滚」+「第三列没有列名，表头乱了」）：
 * 之前那套 `hidden @xl:table-cell` 会逐档藏掉 tok / 花费 / 首字 / 体量，于是同一张表在
 * 不同窗口宽度下列都不一样；表头与单元格各写一份可见性还会错位（真机踩过：表头藏了、格子还在）。
 * 现在：列名固定、列全在，容器装不下就整张表横向滚（外层 `overflow-x-auto`）。
 */
interface LedgerColumn {
    /** 可排序列才有 key；「类型」「内容」是纯展示列 */
    readonly key?: LedgerSortKey;
    readonly label: string;
    readonly align: 'left' | 'right';
    /** 这一列自己的类名（宽度 / 等宽数字 / 弱化色）；缺省按内容撑 */
    readonly className?: string;
    /** 表头悬浮说明 —— 口径容易混的列（轮耗时 vs 耗时）必须写清 */
    readonly hint?: string;
}

const COLUMNS: readonly LedgerColumn[] = [
    { key: 'at', label: '时刻', align: 'left', className: 'tabular-nums text-muted-foreground' },
    { key: 'turn', label: '轮', align: 'right', className: 'tabular-nums' },
    { key: 'step', label: '步', align: 'right', className: 'tabular-nums' },
    { label: '类型', align: 'left' },
    { label: '内容', align: 'left', className: 'w-96 max-w-96' },
    { key: 'input', label: 'tok 入', align: 'right', className: 'tabular-nums' },
    { key: 'output', label: 'tok 出', align: 'right', className: 'tabular-nums' },
    {
        key: 'turnDuration',
        label: '轮耗时',
        align: 'right',
        className: 'tabular-nums text-muted-foreground',
        hint: '这一轮从开始到现在的总时长（同一轮每行一样）',
    },
    { key: 'duration', label: '耗时', align: 'right', className: 'tabular-nums', hint: '这一行自己花了多久' },
    { key: 'cost', label: '花费', align: 'right', className: 'tabular-nums' },
    { key: 'ttfb', label: '首字', align: 'right', className: 'tabular-nums', hint: '首字节延迟' },
    {
        key: 'bytes',
        label: '体量',
        align: 'right',
        className: 'tabular-nums',
        hint: 'system + 工具 + 消息 三段之和',
    },
];

/** 排序下拉用那份（只取有 key 的列） */
const SORTABLE: readonly { key: LedgerSortKey; label: string }[] = COLUMNS.filter(
    (column): column is LedgerColumn & { key: LedgerSortKey } => column.key !== undefined,
).map((column) => ({ key: column.key, label: column.label }));

/** 给 aria-label / 排序按钮用的短名（每列都有） */
const LABEL_OF: Record<LedgerSortKey, string> = {
    at: '时刻',
    turn: '轮',
    step: '步',
    duration: '耗时',
    turnDuration: '轮耗时',
    input: 'tok 入',
    output: 'tok 出',
    cost: '花费',
    ttfb: '首字',
    bytes: '体量',
};

function SortHead({
    column,
    align,
    hint,
    sort,
    onSortChange,
}: {
    column: { key: LedgerSortKey; label: string };
    align: 'left' | 'right';
    hint?: string;
    sort: LedgerSort;
    onSortChange: (next: LedgerSort) => void;
}): React.JSX.Element {
    const active = sort.key === column.key;
    // 点已排序的列 = 换方向；点别的列 = 换列并从升序开始（人的预期是「先小到大再反过来」）
    const toggle = (): void => {
        onSortChange(active ? { key: column.key, desc: !sort.desc } : { key: column.key, desc: false });
    };
    return (
        <TableHead
            className={`${align === 'left' ? 'text-left' : 'text-right'} text-xs`}
            aria-sort={active ? (sort.desc ? 'descending' : 'ascending') : 'none'}
        >
            <button
                type="button"
                onClick={toggle}
                className={`inline-flex items-center gap-1 ${active ? 'text-foreground' : 'text-muted-foreground hover:text-foreground'}`}
                title={`按${column.label}排序${hint === undefined ? '' : ` · ${hint}`}`}
            >
                {column.label}
                {active ? (
                    sort.desc ? (
                        <ArrowDown className="size-3" />
                    ) : (
                        <ArrowUp className="size-3" />
                    )
                ) : (
                    <ChevronsUpDown className="size-3 opacity-40" />
                )}
            </button>
        </TableHead>
    );
}

/** 一行：点它开抽屉；再点同一行关（选中态跟着 `selectedKey`） */
function LedgerTableRow({
    entry,
    selected,
    onOpen,
    rowRef,
}: {
    entry: LedgerEntry;
    selected: boolean;
    onOpen: () => void;
    rowRef: (element: HTMLTableRowElement | null) => void;
}): React.JSX.Element {
    const row = entry.row;
    const metricOf = (key: string): string | undefined => row.metrics.find((metric) => metric.key === key)?.text;
    const bytes = ['diy2.request.system_bytes', 'diy2.request.tools_bytes', 'diy2.request.messages_bytes']
        .map((name) => num(row.attrs[name]))
        .filter((value): value is number => value !== undefined);
    const time = row.at.length >= 19 ? row.at.slice(11, 19) : row.at;
    // tok 拆两列（用户 2026-12-12）：直读 attrs，不用原来那条 `入→出` 的拼串
    const tokensIn = num(row.attrs['gen_ai.usage.input_tokens']);
    const tokensOut = num(row.attrs['gen_ai.usage.output_tokens']);
    return (
        <TableRow
            ref={rowRef}
            data-state={selected ? 'selected' : undefined}
            tabIndex={0}
            onClick={onOpen}
            onKeyDown={(event) => {
                // 行是 div 质感的东西，但键盘也要能打开：Enter / Space 与点击同一个动作
                if (event.key !== 'Enter' && event.key !== ' ') return;
                event.preventDefault();
                onOpen();
            }}
            className="cursor-pointer text-xs"
            title={`${row.title}${row.subtitle === undefined ? '' : ` · ${row.subtitle}`} · ${entry.turnId}`}
        >
            {/* 列顺序 = `COLUMNS`：时刻 / 轮 / 步 / 类型 / 内容 / tok 入 / tok 出 / 轮耗时 / 耗时 / 花费 / 首字 / 体量 */}
            <TableCell className="tabular-nums text-muted-foreground">{time}</TableCell>
            <TableCell className="text-right tabular-nums">{entry.turnNumber}</TableCell>
            {/* 步号 = 这一轮的第几次模型请求（轮首那条压缩还没进任何一步 → `—`，不硬凑 0） */}
            <TableCell className="text-right tabular-nums text-muted-foreground">
                {entry.stepNumber === undefined ? '—' : entry.stepNumber}
            </TableCell>
            <TableCell>
                <span className={`rounded px-1 py-0.5 ${tagClassOf(row.kind)}`}>{row.title}</span>
                {row.live === true ? (
                    <span className="ml-1 animate-pulse text-primary">运行中</span>
                ) : null}
                {row.failed ? <span className="ml-1 text-destructive">失败</span> : null}
            </TableCell>
            {/* 「内容」是有界的那一列（`w-96` = 24rem）：不给上限，一条长工具入参能把表撑到天边 */}
            <TableCell className="max-w-96">
                <span className="flex min-w-0 items-center gap-2">
                    <span className="min-w-0 truncate text-muted-foreground">{row.subtitle ?? '—'}</span>
                    {row.deltaBadge === undefined ? null : (
                        <span className="shrink-0 truncate text-xs text-muted-foreground opacity-70">
                            较上一步 {row.deltaBadge}
                        </span>
                    )}
                </span>
            </TableCell>
            <TableCell className="text-right tabular-nums">{tokensIn === undefined ? '—' : tokensIn}</TableCell>
            <TableCell className="text-right tabular-nums">{tokensOut === undefined ? '—' : tokensOut}</TableCell>
            {/* 轮耗时 = 这一轮的总时长（同一轮每行一样，弱化色）；耗时 = 这一行自己的 */}
            <TableCell className="text-right tabular-nums text-muted-foreground">{ms(entry.turnDurationMs)}</TableCell>
            <TableCell className="text-right tabular-nums">{ms(row.durationMs)}</TableCell>
            <TableCell className="text-right tabular-nums">{metricOf('cost') ?? '—'}</TableCell>
            <TableCell className="text-right tabular-nums">{metricOf('ttfb') ?? '—'}</TableCell>
            <TableCell className="text-right tabular-nums">
                {bytes.length === 0 ? '—' : kb(bytes.reduce((sum, value) => sum + value, 0))}
            </TableCell>
        </TableRow>
    );
}

/** 表 + 表头（纯展示：排序状态与选中由外面给，SSR 也能钉住结构） */
export function LedgerTable({
    entries,
    sort,
    onSortChange,
    selectedKey,
    onOpen,
    rowRefOf,
}: {
    entries: readonly LedgerEntry[];
    sort: LedgerSort;
    onSortChange: (next: LedgerSort) => void;
    selectedKey: string | null;
    onOpen: (key: string) => void;
    rowRefOf?: (key: string) => (element: HTMLTableRowElement | null) => void;
}): React.JSX.Element {
    return (
        // 装不下就横向滚（用户 2026-12-12「表格宽度过宽，给左右滚动条」）：
        // 列不再逐档隐去，宽度交给这一条滚动条 —— 列名与数据永远一一对应，不会错位。
        <div className="min-w-0 overflow-x-auto">
            <Table className="min-w-max">
                <TableHeader className="sticky top-0 z-10 bg-background">
                    <TableRow>
                        {COLUMNS.map((column) =>
                            column.key === undefined ? (
                                <TableHead
                                    key={column.label}
                                    className={`${column.align === 'left' ? 'text-left' : 'text-right'} text-xs`}
                                    title={column.hint}
                                >
                                    {column.label}
                                </TableHead>
                            ) : (
                                <SortHead
                                    key={column.key}
                                    column={{ key: column.key, label: column.label }}
                                    align={column.align}
                                    {...(column.hint === undefined ? {} : { hint: column.hint })}
                                    sort={sort}
                                    onSortChange={onSortChange}
                                />
                            ),
                        )}
                    </TableRow>
                </TableHeader>
                <TableBody>
                    {entries.map((entry) => {
                        const key = keyOfEntry(entry);
                        return (
                            <LedgerTableRow
                                key={key}
                                entry={entry}
                                selected={key === selectedKey}
                                onOpen={() => onOpen(key)}
                                rowRef={rowRefOf?.(key) ?? ((): void => undefined)}
                            />
                        );
                    })}
                </TableBody>
            </Table>
        </div>
    );
}

export function TraceLedger({
    chatId,
    prompts,
    tools,
}: {
    chatId: string;
    /** 每一轮「人说的那句话」（`turnId → text`）：对话条目里第一条 human 的 chat。没有就不给这一行 */
    prompts?: Record<string, string>;
    /** 对话流里的工具条目（实时 + 完整入参）：用来补「进行中」那一行（u100） */
    tools?: readonly ToolItemView[];
}): React.JSX.Element {
    const [spans, setSpans] = React.useState<RecentSpan[] | undefined>(undefined);
    /** DB 请求账（`agent_turn_requests`）：请求行的骨架 / 指标主源；空 = 回退 span */
    const [requests, setRequests] = React.useState<TurnRequestView[] | undefined>(undefined);
    /** 内存环的容量（空态里说清「窗口有多大」；读不到就不说，不编数字） */
    const [capacity, setCapacity] = React.useState<number | undefined>(undefined);
    const [failed, setFailed] = React.useState<string | undefined>(undefined);

    /*
     * 数据源分两段（u32，用户 2026-12-09：「为什么是轮询？事件观测形式不行吗？」）：
     *
     *   · **首帧/补历史**：一次 `/api/traces/recent` 快照 —— 进来时该看到已经跑过什么；
     *   · **之后靠推**：订阅这条房间的事件流（`client.watch`），span 一结束就进账本。
     *
     * 第二轮起原本写的是 `setInterval(load, 2000)` —— 它慢 2 秒，而且每次轮询自己
     * 又产生一条 rpc span。拉一个正在长生的监控，不该用轮询。
     *
     * `client.watch` 是可选方法（内存版 / 测试替身可能没有）：没有就退回轮询，
     * 否则「不支持推送」的宿主会看到一张**永不更新**的账本，比慢更坏。
     */
    React.useEffect(() => {
        let alive = true;
        const load = async (): Promise<RecentSpan[] | undefined> => {
            try {
                // 按房间筛：一个实例上可能同时有多个房间在跑
                // `chat` 参数让**服务端**也知道是哪个房间（u51）：内存环里没有它的 span 时
                // 服务端会改读落盘（实例重启过 / 被别的房间挤出 500 条窗口都不该等于「看不到」）。
                const res = await fetch(`/api/traces/recent?limit=500&chat=${encodeURIComponent(chatId)}`, {
                    headers: { accept: 'application/json' },
                });
                if (!res.ok) throw new Error(`HTTP ${String(res.status)}`);
                const body = (await res.json()) as {
                    enabled?: boolean;
                    spans?: RecentSpan[];
                    stats?: { capacity?: number };
                    source?: 'memory' | 'disk';
                };
                if (!alive) return undefined;
                if (body.enabled === false) {
                    setFailed('这条实例没装调用链（观测关着）');
                    return undefined;
                }
                const chatSpans = (body.spans ?? []).filter(
                    (span) =>
                        str(span.attrs?.['gen_ai.conversation.id']) === chatId ||
                        str(span.attrs?.['diy2.room.id']) === chatId,
                );
                // **合并不覆盖**：快照在飞的那会儿，推送可能已经到了 —— 直接 `setSpans(快照)`
                // 会把那几条涃掉，界面上表现为「一闪就没了」。按 `seq` 去重、保新。
                setSpans((current) => mergeSpans(chatSpans, current));
                setCapacity(body.stats?.capacity);
                setFailed(undefined);
                return chatSpans;
            } catch (error) {
                if (alive) setFailed(error instanceof Error ? error.message : String(error));
                return undefined;
            }
        };
        const loadRequests = async (): Promise<void> => {
            try {
                const res = await fetch(`/api/traces/requests?chat=${encodeURIComponent(chatId)}&limit=500`, {
                    headers: { accept: 'application/json' },
                });
                if (!res.ok) return;
                const body = (await res.json()) as { requests?: TurnRequestView[] };
                if (!alive) return;
                setRequests(body.requests ?? []);
            } catch {
                /* 读不到就回退 span 拼请求行（老轮次 / 接口不可用） */
            }
        };
        void load();
        void loadRequests();

        let refreshTimer: ReturnType<typeof setTimeout> | undefined;
        const watch = client.watch;
        if (watch === undefined) {
            // 兜底：宿主没有推送能力时退回轮询（慢，但账本不会冻住）
            const timer = setInterval(() => {
                void load();
                void loadRequests();
            }, 2000);
            return () => {
                alive = false;
                clearInterval(timer);
                if (refreshTimer !== undefined) clearTimeout(refreshTimer);
            };
        }
        const off = watch.call(client, chatId, (event) => {
            if (!alive || event.kind !== 'trace') return;
            const span = event.span as RecentSpan;
            setSpans((current) => mergeSpans([span], current));
            // 请求 span 结束 / 整轮收尾时，DB 的请求账可能刚写完：稍等一拍刷新（防与落库抢先后）
            if (span.name === 'diy2.llm.request' || span.name === 'diy2.turn') {
                if (refreshTimer !== undefined) clearTimeout(refreshTimer);
                refreshTimer = setTimeout(() => {
                    void loadRequests();
                }, 250);
            }
        });
        return () => {
            alive = false;
            if (refreshTimer !== undefined) clearTimeout(refreshTimer);
            off();
        };
    }, [chatId]);

    const turns = React.useMemo(
        () => buildLedger(spans ?? [], prompts, tools, requests),
        [spans, prompts, tools, requests],
    );

    /**
     * 排序：缺省按时刻升序（原来账本就是时间序）。
     *
     * 状态放在这一层而不是「每轮一个」：人点了「按耗时排」是想看**整场**最慢的那几步，
     * 不是每轮内部各排一次（那样列头点了跟没点一样）。
     */
    const [sort, setSort] = React.useState<LedgerSort>({ key: 'at', desc: false });
    /**
     * 打开着的是哪一行（`turnId#rowIndex`）。**不再**缺省选中最后一个请求 ——
     * 抽屉一进来就盖住半张表，等于「打开执行视图先被挡一下」。
     */
    const [selectedKey, setSelectedKey] = React.useState<string | null>(null);
    const rowRefs = React.useRef(new Map<string, HTMLTableRowElement | null>());

    /**
     * 类型过滤（u92）：空 = 不筛。**只藏行**，轮号 / 步号不重排 —— 它们是现场编号，
     * 筛一下就重排等于撒谎。
     */
    const [kinds, setKinds] = React.useState<readonly RowKind[]>([]);
    const allEntries = React.useMemo(() => sortLedgerEntries(ledgerEntriesOf(turns), sort), [turns, sort]);
    const availableKinds = React.useMemo(() => kindsOf(allEntries), [allEntries]);
    const entries = React.useMemo(() => filterEntriesByKind(allEntries, kinds), [allEntries, kinds]);
    const activeEntry = React.useMemo(
        () => entries.find((entry) => keyOfEntry(entry) === selectedKey),
        [entries, selectedKey],
    );

    /**
     * 刚因为「点到面板外」被关掉的那一行 + 时刻。
     *
     * 为什么需要：非模态抽屉在 pointerdown 时就收起，而行的 `onClick` 紧随其后
     * （同一次点击）—— 不吞掉它的话，效果是「点同一行：关了又立刻开」，也就是关不掉。
     * 只吞「同一个 key 且在 250ms 内」的那一下：换行照常切、过一会儿再点同一行也照常开。
     */
    const dismissedRef = React.useRef<{ at: number; key: string | null }>({ at: 0, key: null });

    const open = (key: string): void => {
        const dismissed = dismissedRef.current;
        if (dismissed.key === key && Date.now() - dismissed.at < 250) {
            dismissedRef.current = { at: 0, key: null };
            return;
        }
        setSelectedKey((current) => nextSelection(current, key));
    };
    const close = (): void => {
        // 关掉后焦点回到刚才那一行：键盘用户的落点不许飘到 body（ESC 之后还得能接着按方向键）
        const key = selectedKey;
        dismissedRef.current = { at: Date.now(), key };
        setSelectedKey(null);
        if (key === null) return;
        requestAnimationFrame(() => rowRefs.current.get(key)?.focus());
    };

    if (failed !== undefined) {
        return <div className="p-6 text-sm text-destructive">{failed}</div>;
    }
    if (spans === undefined) {
        return <div className="p-6 text-sm text-muted-foreground">读取中…</div>;
    }
    if (turns.length === 0) {
        // 这里**不许臆断原因**。第一版写的是「说明这些轮次过去较久了」—— 用户当场反问
        // 「为啥挤出缓冲？我还在对话中呢？」，而真因是观测自己的 RPC 灌满了环（已修，
        // 见 `span-ring.ts` 的 `keep`）。剩下能把会话 span 弄没的只有两件，两件都直说。
        //
        // u51 起又走了一步：**内存里没有就去读盘**（服务端 `trace-disk.ts`）。所以走到这里
        // 意味着「内存和落盘都没有」，措辞得跟着变 —— 否则又是「瞎断原因」。
        return (
            <div className="mx-auto mt-16 max-w-md text-center text-sm text-muted-foreground">
                这个房间没有执行记录（内存和落盘都查过了）。
                <p className="mt-2 text-xs">
                    内存里没有：实例重启过（span 随进程没了），或这些轮次已滑出窗口
                    {capacity === undefined
                        ? '（内存环只留最近若干条会话 span）'
                        : `（只留最近 ${String(capacity)} 条会话 span）`}
                    。落盘里也没有：`log/trace/*.jsonl` 里找不到这个房间的 span。
                </p>
                <p className="mt-2 text-xs">发一句，让 bot 跑起来就能看到。</p>
            </div>
        );
    }
    return (
        <div className="flex h-full min-h-0 flex-col gap-2 p-3">
            {/* 只留排序入口（用户 2026-12-12：删掉「N 轮 · N 步 · 来自落盘（…）」与「点一行看详情…」两段文字）。
                列不再按宽度隐去，所以也不再需要「窄屏下也要能排序」的那个理由。 */}
            <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                {/* 类型多选（u92）：只关注模型请求时，把工具与压缩点掉即可 */}
                <KindFilter available={availableKinds} active={kinds} onChange={setKinds} />
                <span className="ml-auto flex items-center gap-1">
                    <span className="opacity-60">排序</span>
                    <Select
                        value={sort.key}
                        onValueChange={(next) => {
                            if (next !== null) setSort({ key: next as LedgerSortKey, desc: sort.desc });
                        }}
                    >
                        <SelectTrigger size="sm" aria-label="排序依据">
                            <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                            {SORTABLE.map((column) => (
                                <SelectItem key={column.key} value={column.key}>
                                    {column.label}
                                </SelectItem>
                            ))}
                        </SelectContent>
                    </Select>
                    <Button
                        variant="ghost"
                        size="icon-sm"
                        onClick={() => {
                            setSort({ ...sort, desc: !sort.desc });
                        }}
                        aria-label={sort.desc ? `改为按${LABEL_OF[sort.key]}升序` : `改为按${LABEL_OF[sort.key]}降序`}
                    >
                        {sort.desc ? <ArrowDown className="size-3.5" /> : <ArrowUp className="size-3.5" />}
                    </Button>
                </span>
            </div>
            {/*
             * 表格这层是**真正要滚的那层**，所以跟对话面用同一套 `MessageScroller`（u104，用户 2026-12-13：
             * 「执行表的更新也需要有聊天文本的动态跟踪的那个能力，也需要有一个箭头可以直接翻到最下面」）：
             * 贴底就跟着新行跑，上翻了就不打扰，不贴底时底部浮出一颗箭头，点一下回到最新。
             * 筛选 / 排序条留在滚动区**外面** —— 它们不该跟着滚走。
             */}
            <MessageScrollerProvider autoScroll defaultScrollPosition="last-anchor">
                <MessageScroller className="min-h-0 flex-1 rounded-md border border-border">
                    <MessageScrollerViewport>
                        {/* `@container`：列宽变体按**这个盒子**的宽度算 */}
                        <MessageScrollerContent className="@container">
                            <LedgerTable
                                entries={entries}
                                sort={sort}
                                onSortChange={setSort}
                                selectedKey={selectedKey}
                                onOpen={open}
                                rowRefOf={(key) => (element) => {
                                    // 回调 ref：行挂上 / 卸下时更新，focus 还原按 key 取
                                    if (element === null) rowRefs.current.delete(key);
                                    else rowRefs.current.set(key, element);
                                }}
                            />
                        </MessageScrollerContent>
                    </MessageScrollerViewport>
                    {/* 不贴底时浮出的「回到最新」箭头（与对话面同一颗） */}
                    <MessageScrollerButton className="rounded-full" />
                </MessageScroller>
            </MessageScrollerProvider>
            {/* 详情：右侧抽屉，**覆盖**而不是挤压 —— 半屏那版把两边都压到 340px，正文没法读 */}
            {/*
             * **非模态**（`modal={false}` + 无遮罩）：读正文时表还得能点 —— 有遮罩的话，
             * 视线里那行根本点不到。
             *
             * 收起走四条路：**点面板外** / 点同一行 / ESC / 右上角 X（用户 2026-12-12：
             * 「应该点击 panel 外就可以收起」）。
             *
             * 这里必须防一手「关了又弹回」：点同一行时，外部点击先把抽屉关掉（pointerdown），
             * 紧接着行上的 click 又把它打开 —— 用户看到的就是「点两次没反应」。
             * `#896` 当时的解法是干脆禁掉外部点击（`disablePointerDismissal`），
             * 代价就是点外面收不起来。现在的解法是把**那一次**点击吞掉（见 `open()`）。
             */}
            <Sheet
                open={activeEntry !== undefined}
                modal={false}
                onOpenChange={(next) => {
                    if (!next) close();
                }}
            >
                <SheetContent
                    side="right"
                    hideOverlay
                    // 宽度要压过 SheetContent 自带的 `data-[side=right]:sm:max-w-sm`（384px）——
                    // 详情里有代码块与并排 diff，384 读不了；同一变体前缀才覆盖得掉
                    className="gap-0 p-0 data-[side=right]:w-full data-[side=right]:sm:max-w-2xl"
                >
                    {activeEntry === undefined ? null : (
                        <RowDetail
                            key={selectedKey ?? ''}
                            row={activeEntry.row}
                            turnId={activeEntry.turnId}
                        />
                    )}
                </SheetContent>
            </Sheet>
        </div>
    );
}
