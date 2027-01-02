// TraceLedger —— **按轮分组的事件账本**：用运行机制的样子看这次会话（u30）。
//
// 用户 2026-12-09：
//   「可以做成 dsh 类似的 Chat/Trajectory 2 个 view，我们可以叫 trace，
//     然后用技术监控的形式表现会话，更贴近实际运行机制」
//   参考 `<upstream>/deepseek-harness/packages/client/ui-trajectory/`。
//
// 与 dsh 的关系（照它学的那几点，不是照抄）：
//   · **一行 = 一个可读步骤**，不是一条原始 span。dsh 的 `TrajectoryCellKind` 是
//     `system / user / context / compacted / message / tool / subtool`；
//     我们这边落成 `轮头 / 模型请求 / 工具 / 压缩`，因为 diy 的一次模型调用本身就
//     带着「system + 历史 + 本轮 + tools」四段的体量（`diy.request.*`）。
//   · **轮是分组单位**：人问的永远是「这一轮为什么这么大 / 为什么慢」，不是「第 37 条 span」。
//   · **指标挨着行**：耗时、token、花费、首字。不然只是一份日志。
//
// 与「对话」视图的分工：那个说「谁说了什么」（给人读），这个说「机器做了什么」
// （给排查读）。两个视图看**同一份数据**，数字必须对得上。
//
// 2026-12-11 用户改形态（两条WorkItem u60 / u61）：
//   「做执行卡的列表变成 table，可以排序，右侧详情可以点开，形式类似 drawer，
//     和老 diy1 app 的任务表的任务详情一样，点击一下弹出，再点一下消失」
// 于是「左列表 + 右常驻半屏」变成「一张可排序的表 + 右滑的 Sheet」。为什么这样更好：
//   · 半屏把两边的宽度都压到 340px 左右（真机会话区只有约 680px），正文没法读；
//   · 表格能按耗时 / token / 花费 / 体量排 —— 「这一轮时间都去哪了」不用逐个点开；
//   · 抽屉是**覆盖**：读详情时表的列不重新折行，关掉就回到原处。

import { compareInstant, localISOString } from '@diy-agent/time';
import { ArrowDown, ArrowUp, ChevronDown, ChevronRight, ChevronsUpDown } from 'lucide-react';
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

import { diy as client } from '../store';
import { intentFromArgs, toolTargetFromArgs } from '@diy-agent/agent-ui-shadcn';
import { reconcileSystem, shapeOfRawBody } from '../lib/raw-reconcile';
import { yamlOfValue } from '../lib/raw-yaml';
import { CodePane, SideBySideDiff } from './CodePane';
import { EditorDiff, REQUEST_DIFF_VIEWS } from './EditorDiff';

/** 后端 `agent_turn_requests` 的一行（`/api/traces/requests`；117/119 起逐请求落库） */
export interface TurnRequestView {
    id: number;
    chatId: string;
    botId: string;
    turn: number;
    turnId: string;
    step: number;
    kind: 'main' | 'vision' | 'summary';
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

export function usd(value: unknown): string | undefined {
    if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
    return value >= 0.01 ? `$${value.toFixed(3)}` : `$${value.toFixed(5)}`;
}

const num = (value: unknown): number | undefined => (typeof value === 'number' ? value : undefined);
const str = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);

/** 「花费」列的口径说明（表头 hint 与单元格缺省 title 共用一份；旧 trace 的 span 会自带 `diy.cost.basis`） */
const COST_BASIS_HINT = '一次模型调用的金额（含 cache 读写折扣，与用量看板同价目同口径）';

/** 这一行花费的口径：优先用 span 自报的 `diy.cost.basis`（旧 trace 会写「不含 cache 折扣」） */
function costBasisOf(attrs: Record<string, unknown>): string {
    return str(attrs['diy.cost.basis']) ?? COST_BASIS_HINT;
}

/** 一行的「种类」——决定左侧标签的措辞与配色（对齐 dsh 的 cell kind 用意） */
export type RowKind = 'turn' | 'user' | 'request' | 'vision' | 'tool' | 'compact' | 'step';

/**
 * 一条账本记录。
 *
 * `kind` 不直接等于 span 名：**一次 `diy.llm.request` 就是人眼里的一行「模型请求」**，
 * 而不是「llm span + 它的 8 个属性」。把 span 翻译成人话是这一层的职责。
 */
export interface LedgerRow {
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
     * 只从 span 算（`diy.request.*`）—— 不进 inspect、不等落盘，所以账本一渲染就有；
     * 点开后的全文差异看「差异」页签（请求原文的编辑器 diff，与账本同一份请求）。
     */
    deltaBadge?: string;
}

/**
 * 这次请求相对上一次变了什么（只用 span 上的 `diy.request.*`）。
 *
 * 字节 / 条数来自 span；system 靠 `system_hash`（内容关时也算真指纹，见 llm-content 的修正）；
 * 工具靠 `tools_bytes` + 名单。**判不出就写「未知」** —— 不说成「未变」。
 */
export function deltaBadgeOf(previous: RecentSpan | undefined, current: RecentSpan): string {
    if (previous === undefined) {
        // 第一次请求：说它**带上了什么**（用户 2026-12-10：「第一行不能是空的」）
        const attrs = current.attrs ?? {};
        const system = num(attrs['diy.request.system_bytes']);
        const chunks = num(attrs['diy.request.system_chunks']);
        const tools = num(attrs['diy.request.tools_bytes']);
        const toolsCount = num(attrs['diy.request.tools_count']);
        const count = num(attrs['diy.request.messages_count']);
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
    const countA = num(a['diy.request.messages_count']);
    const countB = num(b['diy.request.messages_count']);
    if (countA !== undefined && countB !== undefined && countA !== countB) {
        const delta = countB - countA;
        parts.push(`${delta > 0 ? '+' : '−'}${String(Math.abs(delta))} 条`);
    }
    const bytesA = num(a['diy.request.messages_bytes']);
    const bytesB = num(b['diy.request.messages_bytes']);
    if (bytesA !== undefined && bytesB !== undefined && bytesA !== bytesB) {
        const delta = bytesB - bytesA;
        parts.push(`${delta > 0 ? '+' : '−'}${kb(Math.abs(delta))}`);
    }
    const hashA = str(a['diy.request.system_hash']);
    const hashB = str(b['diy.request.system_hash']);
    parts.push(
        hashA === undefined || hashB === undefined
            ? 'system 未知（无指纹）'
            : hashA === hashB
              ? 'system 未变'
              : 'system 变了',
    );
    const toolsA = num(a['diy.request.tools_bytes']);
    const toolsB = num(b['diy.request.tools_bytes']);
    const namesA = str(a['diy.request.tool_names']);
    const namesB = str(b['diy.request.tool_names']);
    if (toolsA !== undefined && toolsB !== undefined && namesA !== undefined && namesB !== undefined) {
        parts.push(toolsA === toolsB && namesA === namesB ? '工具 未变' : '工具 变了');
    }
    return parts.length === 0 ? '构成未变' : parts.join(' · ');
}

/** 一次模型请求 → 一行 */
export function requestRowOf(span: RecentSpan, requestIndex: number): LedgerRow {
    const attrs = span.attrs ?? {};
    const metrics: { key: string; text: string }[] = [];
    const model = str(attrs['gen_ai.request.model']);
    const tokensIn = num(attrs['gen_ai.usage.input_tokens']);
    const tokensOut = num(attrs['gen_ai.usage.output_tokens']);
    if (tokensIn !== undefined) metrics.push({ key: 'tok', text: `${String(tokensIn)}→${String(tokensOut ?? 0)}` });
    const cost = usd(attrs['gen_ai.usage.cost']);
    if (cost !== undefined) metrics.push({ key: 'cost', text: cost });
    const ttfb = num(attrs['diy.llm.ttfb_ms']);
    if (ttfb !== undefined) metrics.push({ key: 'ttfb', text: ms(ttfb) });
    // 四段体量：这是「这一轮为什么这么大」的唯一直接答案
    const system = num(attrs['diy.request.system_bytes']);
    const tools = num(attrs['diy.request.tools_bytes']);
    const messages = num(attrs['diy.request.messages_bytes']);
    if (system !== undefined) metrics.push({ key: 'sys', text: kb(system) });
    if (tools !== undefined) metrics.push({ key: 'tools', text: kb(tools) });
    if (messages !== undefined) metrics.push({ key: 'msgs', text: kb(messages) });
    const count = num(attrs['diy.request.messages_count']);
    if (count !== undefined) metrics.push({ key: '条数', text: String(count) });
    const finish = str(attrs['diy.llm.finish_reason']);
    if (finish !== undefined) metrics.push({ key: '结束', text: finish });
    // 思考量（u103）：span 上只有字数没有正文（正文在对话条目流里）。
    // 先在行上把「这一步想了多少」说出来 —— 完整思考内容要等条目流接进执行视图。
    const thinkChars = num(attrs['diy.llm.reasoning_chars']);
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
    requestIndex: number | undefined,
): LedgerRow {
    // 看图请求（vision）没有 `diy.llm.request` span（它是 read_image 工具里的一次无历史子调用）：
    // span 缺的 token 两列从 DB 行补上 —— 不然表格的 tok 入/出 / 概览就只剩 `—`。
    const spanAttrs = span?.attrs ?? {};
    const attrs: Record<string, unknown> = {
        ...spanAttrs,
        ...(spanAttrs['gen_ai.usage.input_tokens'] === undefined
            ? { 'gen_ai.usage.input_tokens': request.inputTokens }
            : {}),
        ...(spanAttrs['gen_ai.usage.output_tokens'] === undefined
            ? { 'gen_ai.usage.output_tokens': request.outputTokens }
            : {}),
    };
    const metrics: { key: string; text: string }[] = [];
    metrics.push({ key: 'tok', text: `${String(request.inputTokens)}→${String(request.outputTokens)}` });
    const cost = usd(request.cost);
    if (cost !== undefined) metrics.push({ key: 'cost', text: cost });
    const ttfb = num(attrs['diy.llm.ttfb_ms']);
    if (ttfb !== undefined) metrics.push({ key: 'ttfb', text: ms(ttfb) });
    const system = num(attrs['diy.request.system_bytes']);
    const tools = num(attrs['diy.request.tools_bytes']);
    const messages = num(attrs['diy.request.messages_bytes']);
    if (system !== undefined) metrics.push({ key: 'sys', text: kb(system) });
    if (tools !== undefined) metrics.push({ key: 'tools', text: kb(tools) });
    if (messages !== undefined) metrics.push({ key: 'msgs', text: kb(messages) });
    const count = num(attrs['diy.request.messages_count']);
    if (count !== undefined) metrics.push({ key: '条数', text: String(count) });
    const finish = request.finishReason ?? str(attrs['diy.llm.finish_reason']);
    if (finish !== undefined) metrics.push({ key: '结束', text: finish });
    const thinkChars = num(attrs['diy.llm.reasoning_chars']);
    if (thinkChars !== undefined && thinkChars > 0) metrics.push({ key: '思考', text: `${String(thinkChars)} 字` });

    const rawModel = request.modelKey ?? str(attrs['gen_ai.request.model']);
    // 看图请求（vision）= read_image 工具里的一次子调用，不进主请求序列：
    // 单独一类 `vision`（表格里有自己的标签色与筛选项、步号列 `—`），不冒充模型请求。
    const vision = request.kind === 'vision';
    const durationMs = request.durationMs ?? span?.duration_ms;
    return {
        kind: vision ? 'vision' : 'request',
        title: vision ? '看图请求' : '模型请求',
        ...(rawModel === undefined ? {} : { subtitle: rawModel }),
        // 与 span 的 `at` 同口径（本地时区 + 偏移）—— 混着 UTC 会在表里差 8 小时
        at: localISOString(new Date(request.at)),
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
 * 家目录缩写成 `~`（一行里 `/Users/you/...` 占掉半个屏），其余原样 —— 短的能一眼认，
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
    const name = str(attrs['gen_ai.tool.name']) ?? span.name.replace('diy.tool.', '');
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
export function isNoopCompact(span: RecentSpan): boolean {
    const outcome = str(span.attrs?.['diy.compact.outcome']);
    return outcome === 'skipped' || outcome === 'skipped-no-gain';
}

export function compactRowOf(span: RecentSpan): LedgerRow {
    const attrs = span.attrs ?? {};
    const before = num(attrs['diy.compact.before.entries']);
    const after = num(attrs['diy.compact.after.entries']);
    const dropped = num(attrs['diy.compact.dropped']);
    const outcome = str(attrs['diy.compact.outcome']);
    const metrics: { key: string; text: string }[] = [];
    if (before !== undefined && after !== undefined)
        metrics.push({ key: '条数', text: `${String(before)} → ${String(after)}` });
    else if (before !== undefined) metrics.push({ key: '压前', text: `${String(before)} 条` });
    if (dropped !== undefined) metrics.push({ key: '丢弃', text: `${String(dropped)} 条` });
    if (attrs['diy.compact.summarized'] === true) metrics.push({ key: '摘要', text: '有' });
    // #321 §4.4：压缩卡写清原因 + 数据（reason 文案 / reasonCode / 空闲·TTL / 桶命中率 / f(gap)）
    const reason = str(attrs['diy.compact.reason']);
    const reasonCode = str(attrs['diy.compact.reason_code']);
    if (reason !== undefined || reasonCode !== undefined) {
        metrics.push({
            key: '原因',
            text: `${reason ?? reasonCode ?? ''}${reasonCode === undefined || reason === undefined ? '' : ` [${reasonCode}]`}`,
        });
    }
    const idleMs = num(attrs['diy.compact.data.idleMs']);
    const ttlMs = num(attrs['diy.compact.data.ttlMs']);
    if (idleMs !== undefined || ttlMs !== undefined) {
        const dur = (ms: number): string =>
            ms >= 3_600_000
                ? `${(ms / 3_600_000).toFixed(1)}h`
                : ms >= 60_000
                  ? `${String(Math.round(ms / 60_000))}m`
                  : `${String(Math.round(ms))}ms`;
        metrics.push({
            key: '空闲/TTL',
            text: `${idleMs === undefined ? '—' : dur(idleMs)} / ${ttlMs === undefined ? '—' : dur(ttlMs)}`,
        });
    }
    const hitRate = num(attrs['diy.compact.data.bucketHitRate']);
    const missProb = num(attrs['diy.compact.data.missProb']);
    const missThreshold = num(attrs['diy.compact.data.missProbThreshold']);
    if (hitRate !== undefined || missProb !== undefined) {
        const pct = (rate: number): string => `${String(Math.round(rate * 100))}%`;
        metrics.push({
            key: '桶命中/期望miss',
            text:
                `${hitRate === undefined ? '—' : pct(hitRate)} / ` +
                `${missProb === undefined ? '—' : pct(missProb)}` +
                (missThreshold === undefined ? '' : `（阈 ${pct(missThreshold)}）`),
        });
    }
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
export interface LedgerTurn {
    turnId: string;
    /** 这一轮的起点（`diy.turn` 的开始时间）；缺 turn span 时退回最早一条 */
    at: string;
    durationMs?: number;
    failed: boolean;
    rows: LedgerRow[];
}

/**
 * span 列表 → 按轮分组、按时间排序的账本。
 *
 * 排序规则：轮内按 `at` 升序（读运行过程要从上到下）。子 span 已经带 `diy.turn.id`（u27），
 * 所以分组是一次遍历，不需要「靠 parent_id 找根再回溯」。
 * `diy.step` **不作为一行**：它是「一步」这个循环刻度，人读的价值不如它下面的请求/工具，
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
        at: localISOString(new Date(item.at)),
        failed: item.state === 'error',
        ...(item.state === 'running' ? { live: true } : {}),
        metrics,
        attrs: { 'gen_ai.tool.name': item.name, ...(item.args === undefined ? {} : { 'tool.args': item.args }) },
        toolName: item.name,
    };
}

/**
 * 视觉看图请求（`diy.vision.request` span）→ 一行。
 *
 * 2026-12-19 口径 A（外部 trace 拥有数据）：看图请求也有自己的 span（挂在 `diy.tool.read_image` 下，
 * 带 model / tok / cost / 耗时 / 结束原因）—— 执行表也直接读它成行，不再依赖 DB 反向拼。
 */
export function visionRowOf(span: RecentSpan): LedgerRow {
    const attrs = span.attrs ?? {};
    const metrics: { key: string; text: string }[] = [];
    const tokensIn = num(attrs['gen_ai.usage.input_tokens']);
    const tokensOut = num(attrs['gen_ai.usage.output_tokens']);
    if (tokensIn !== undefined) metrics.push({ key: 'tok', text: `${String(tokensIn)}→${String(tokensOut ?? 0)}` });
    const cost = usd(attrs['gen_ai.usage.cost']);
    if (cost !== undefined) metrics.push({ key: 'cost', text: cost });
    const ttfb = num(attrs['diy.llm.ttfb_ms']);
    if (ttfb !== undefined) metrics.push({ key: 'ttfb', text: ms(ttfb) });
    const finish = str(attrs['diy.llm.finish_reason']);
    if (finish !== undefined) metrics.push({ key: '结束', text: finish });
    const model = str(attrs['gen_ai.request.model']) ?? str(attrs['diy.llm.model']);
    return {
        kind: 'vision',
        title: '看图请求',
        ...(model === undefined ? {} : { subtitle: model }),
        at: span.at,
        ...(span.duration_ms === undefined ? {} : { durationMs: span.duration_ms }),
        failed: span.status === 'error',
        metrics,
        attrs,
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
        const turnId = str(span.attrs?.['diy.turn.id']);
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
        const turnSpan = list.find((span) => span.name === 'diy.turn');
        const rows: LedgerRow[] = [];
        // 先排序再编号：`requests[i]` 的顺序必须和 `/api/traces/inspect` 一致（它也按发生顺序），
        // 否则「点第 2 次请求」会拿到第 1 次的 system。
        const ordered = [...list].sort((a, b) => compareInstant(a.at, b.at));
        // **口径 A（2026-12-19）**：结构/请求行主读 span（含 `diy.vision.request`）；
        // 只有这一轮根本没任何请求 span（trace 轮转 / 盘被清 / 历史旧轮）才回退 DB 请求账。
        const hasRequestSpans = ordered.some(
            (span) => span.name === 'diy.llm.request' || span.name === 'diy.vision.request',
        );
        const useDbRequests = !hasRequestSpans && dbRequests.length > 0;
        let requestIndex = 0;
        let previousRequest: RecentSpan | undefined;
        for (const span of ordered) {
            if (span.name === 'diy.llm.request') {
                if (useDbRequests) continue;
                const row = requestRowOf(span, ++requestIndex);
                row.deltaBadge = deltaBadgeOf(previousRequest, span);
                previousRequest = span;
                rows.push(row);
            } else if (span.name === 'diy.vision.request') {
                if (useDbRequests) continue;
                rows.push(visionRowOf(span));
            } else if (span.name.startsWith('diy.tool.')) rows.push(toolRowOf(span));
            else if (span.name === 'diy.compact') {
                if (!isNoopCompact(span)) rows.push(compactRowOf(span));
            }
        }
        if (useDbRequests) {
            // 无 span 请求的旧轮：光靠 DB 请求账画整轮（tok / 花费 / 耗时 / 结束原因是 DB 真源）。
            const llmSpans = ordered.filter((span) => span.name === 'diy.llm.request');
            // 序号只给**主请求**（kind=main）：`vision`（看图）是辅助请求，不进模型请求序列 ——
            // 既没有 `diy.llm.request` span，也没有内容仓正文（seq 是主请求的 1..N）。
            // 以前拿 DB 行索引当序号，中间多一条 vision 就把后面全错位一位：
            // 最后一主请求变成「第 23 次」，inspect/内容仓只有 22 次 → 「trace 里没有…」。
            let mainIndex = 0;
            for (const request of dbRequests) {
                const isMain = request.kind !== 'vision';
                const span = isMain ? llmSpans[mainIndex] : undefined;
                if (isMain) mainIndex += 1;
                const row = requestRowOfDb(request, span, isMain ? mainIndex : undefined);
                if (isMain && span !== undefined) {
                    const previousSpan = mainIndex > 1 ? llmSpans[mainIndex - 2] : undefined;
                    row.deltaBadge = deltaBadgeOf(previousSpan, span);
                }
                rows.push(row);
            }
        }
        // 工具**条目**里还没有对应 span 的（= 正在跑、或 span 还没导出）：补成行（u100）。
        // 按 `gen_ai.tool.call.id` 对齐，避免同一把工具画两次。
        const spanCalls = new Set(
            list
                .filter((span) => span.name.startsWith('diy.tool.'))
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
        rows.sort((a, b) => compareInstant(a.at, b.at));
        const times = list.map((span) => span.at).sort(compareInstant);
        const requestTimes = dbRequests.map((request) => localISOString(new Date(request.at))).sort(compareInstant);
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
    turns.sort((a, b) => compareInstant(b.at, a.at));
    return turns;
}

/** 种类 → 标签配色（只用语义色，见 DESIGN） */
export function tagClassOf(kind: RowKind): string {
    if (kind === 'user') return 'bg-accent text-foreground';
    if (kind === 'request') return 'bg-primary/10 text-primary';
    // 看图请求是辅助调用，不上调色板色（DESIGN 只给四档状态色）：用淡墨 + 自己的文字
    if (kind === 'vision') return 'bg-muted text-muted-foreground';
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

interface TurnInspect {
    turnId: string;
    requests: InspectRequestView[];
    contentSource: string;
    note?: string;
}

/**
 * 一轮的全文报告：只在该轮第一次点开页签时拉一次。
 *
 * `seq` 给了就只让后端补这一步的逐条正文（其余步只给骨架）—— 一轮几十步时整轮带全文
 * 是 7 MB / 8 s（2026-12-23 实测），点开一行只需要那一步的「全量 / 体量」。
 */
function useTurnInspect(
    turnId: string,
    seq: number | undefined,
    enabled: boolean,
): { data?: TurnInspect; error?: string } {
    const [data, setData] = React.useState<TurnInspect | undefined>(undefined);
    const [error, setError] = React.useState<string | undefined>(undefined);
    React.useEffect(() => {
        if (!enabled || data !== undefined) return;
        let alive = true;
        void (async () => {
            try {
                const seqParam = seq === undefined ? '' : `&seq=${String(seq)}`;
                const res = await fetch(`/api/traces/inspect?turn=${encodeURIComponent(turnId)}${seqParam}`, {
                    headers: { accept: 'application/json' },
                });
                if (!res.ok) {
                    const failBody = (await res.json().catch(() => ({}))) as { error?: string };
                    if (alive) setError(failBody.error ?? `HTTP ${String(res.status)}`);
                    return;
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
    }, [turnId, seq, enabled, data]);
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
    return <CodePane text={yaml} empty="（这一步没有属性）" yaml />;
}

/**
 * 页签 id：模型请求共平级页签 `概览 / 分节 / 差异 / 全量 / 体量 / 输出`（默认差异）。
 *
 * 2026-12-17 用户：「差异 + 原始合并到一个 tab」（u60）—— 原来「差异」是服务端算好的
 * 逐条摘要、「原始」是这一步实际发出去的请求体；现在同一个「差异」页签直接展示
 * 本步相对上一步的**请求全文编辑器 diff**（YAML 化 + 层次折叠，公共组件 `EditorDiff`），
 * 元信息（地址 / 字节 / 指纹 / 来源）与 system 对账留在框上方。
 */
type PaneId = 'overview' | 'sections' | 'diff' | 'full' | 'bytes' | 'output' | 'callInput' | 'callOutput';

const PANE_LABEL: Record<PaneId, string> = {
    overview: '概览',
    sections: '分节',
    diff: '差异',
    full: '全量',
    bytes: '体量',
    output: '输出',
    callInput: '入参',
    callOutput: '结果',
};

function panesOf(row: { kind: RowKind; requestIndex?: number | undefined }): PaneId[] {
    // 2026-12-10 用户：「差异和全量升级到顶部 tab 分开吧，嵌套太占地方」——
    // 原来是「输入」页签里再一排二级切换，多占一行高度；现在平级页签。
    //
    // `requestIndex` 缺省 = 辅助请求（看图 vision）：它不进主请求序列，没有内容仓正文，
    // 也没有 inspect 详情 —— 只给概览，不挂全文 / 差异页签（否则会指错一步）。
    if (row.kind === 'request') {
        if (row.requestIndex === undefined) return ['overview'];
        return ['overview', 'sections', 'diff', 'full', 'bytes', 'output'];
    }
    if (row.kind === 'tool') return ['overview', 'callInput', 'callOutput'];
    return ['overview'];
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
    // 不再甩锅给 `DIY_OTEL_CONTENT`（u99）：捕获是恒开的，正文在正文仓里；没有只能是「当时没这一份」
    return '这一步没有正文：正文仓（`~/.diy/content/`）里没有这一轮、会话日志也没存 —— 可能早于正文仓（##75，2026-12-12）上线，或已按保留期清掉。下面只有 80 字 preview，做不了逐行 diff。';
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
                <SideBySideDiff before={localSystem} after={rawSystem} height="max-h-96" yaml />
            )}
        </div>
    );
}

/**
 * 「差异」页签（u60：合并原「差异」+「原始」）：本步请求全文 ↔ 上一步请求全文的编辑器文本 diff。
 *
 * 原来两个页签看的是同一件事的两半 —— 「差异」是服务端算好的逐条摘要（受内容捕获与
 * 对齐口径影响），「原始」是这一步实际发出去的请求体；现在直接用同一份原件做
 * VS Code 式全文 diff（公共组件 `EditorDiff`，YAML 化 + 层次折叠），一步的完整内容与
 * 变化一起看到。原件元信息（地址 / 字节 / 指纹 / 来源）与 system 对账留在框上方。
 */
function RequestDiffBody({
    raw,
    previousRaw,
    hasPrevious,
    detail,
}: {
    raw: { data?: RawRequestView; reason?: string };
    previousRaw: { data?: RawRequestView; reason?: string };
    /** 有没有上一步请求可以比较（同轮前一次；本步是这一轮第 1 次时退到上一轮最后一次） */
    hasPrevious: boolean;
    detail: InspectRequestView | undefined;
}): React.JSX.Element {
    if (raw.reason !== undefined) return <div className="py-1 text-xs text-muted-foreground">{raw.reason}</div>;
    if (raw.data === undefined) return <div className="py-1 text-xs text-muted-foreground">读取中…</div>;
    // 有上一步时，上一步的正文也拉一次：两者都到齐再 diff（否则会先闪一帧单栏）
    const expectPrevious = hasPrevious;
    if (expectPrevious && previousRaw.data === undefined && previousRaw.reason === undefined) {
        return <div className="py-1 text-xs text-muted-foreground">读取中…</div>;
    }
    const shape = shapeOfRawBody(raw.data.body);
    return (
        <div className="flex h-full min-h-0 flex-1 flex-col gap-1.5">
            <div className="flex flex-wrap items-center gap-x-3 text-xs text-muted-foreground">
                <span>
                    {raw.data.method} {raw.data.url}
                </span>
                <span className="tabular-nums">{kb(raw.data.bytes)}</span>
                <span className="font-mono">sha256 {raw.data.sha256.slice(0, 12)}…</span>
                {/* 正文来自哪儿要说清：内容仓那份是**分段重组**的（逐字节原件不再单独保存） */}
                <span>
                    {raw.data.source === 'content'
                        ? raw.data.reconstructed === true
                            ? '内容仓（分段重组）'
                            : '内容仓'
                        : '旧 raw（逐字节）'}
                </span>
                {raw.data.modelKey === undefined ? null : <span>{raw.data.modelKey}</span>}
                <span>（解压后校验一致）</span>
            </div>
            <SystemReconcile rawSystem={shape?.system} localSystem={detail?.system} />
            {expectPrevious && previousRaw.reason !== undefined ? (
                <div className="text-xs text-muted-foreground">
                    上一步正文拿不到（{previousRaw.reason}），下面只显示本步全文。
                </div>
            ) : null}
            {hasPrevious ? null : (
                <div className="text-xs text-muted-foreground">
                    这是这个会话的第一次模型请求，没有上一步可比较，下面显示本步全文。
                </div>
            )}
            <EditorDiff
                before={previousRaw.data?.body}
                after={raw.data.body}
                views={REQUEST_DIFF_VIEWS}
                height="min-h-0 flex-1"
                empty="（请求体是空的）"
            />
        </div>
    );
}

export function RowDetail({
    row,
    turnId,
    previousRequest,
    maximized = false,
    onToggleMaximize,
}: {
    row: LedgerRow;
    turnId: string;
    /** 上一步模型请求（差异页签的基线）：同轮前一次；本步是这一轮第 1 次时退到上一轮最后一次 */
    previousRequest: { turnId: string; seq: number } | undefined;
    /** 抽屉是否已最大化（给了 `onToggleMaximize` 才出按钮） */
    maximized?: boolean;
    onToggleMaximize?: () => void;
}): React.JSX.Element {
    const panes = panesOf(row);
    // 首屏「差异」（用户 2026-12-10）：选中一个模型请求就该直接看到「比上一步多了什么」
    const [pane, setPane] = React.useState<PaneId>(panes.includes('diff') ? 'diff' : 'overview');
    // 只有需要全文的页签才拉 —— 「概览」不该为了一次展开去读几十 MB 文件
    // `diff` 也要 inspect：原件里的 system 要拿本机那份来对账（u49）
    const needsInspect = pane === 'diff' || pane === 'full' || pane === 'bytes';
    const { data, error } = useTurnInspect(
        turnId,
        row.kind === 'request' ? row.requestIndex : undefined,
        needsInspect && row.kind === 'request',
    );
    const detail = row.requestIndex === undefined ? undefined : data?.requests[row.requestIndex - 1];
    const raw = useRawRequest(turnId, row.requestIndex, pane === 'diff' && row.kind === 'request');
    // 上一步请求的正文做并排 diff（同轮前一次；本步是这一轮第 1 次时是上一轮最后一次）
    const previousRaw = useRawRequest(
        previousRequest?.turnId ?? turnId,
        previousRequest?.seq,
        pane === 'diff' && row.kind === 'request',
    );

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
            const finish = str(row.attrs['diy.llm.finish_reason']);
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
        // 「差异」页签的正文走内容仓（`raw` / `previousRaw`，按 turnId+seq），**不依赖 inspect** ——
        // inspect 只是拿去对账 system；它读不到（trace 轮转 / 落盘丢）时照样把 diff 画出来。
        // 2026-12-10 用户：「差异和全量升级到顶部 tab 分开吧，嵌套太占地方」；
        // 2026-12-17：「差异」+「原始」合并成一个 tab（u60）
        if (pane === 'diff') {
            return (
                <RequestDiffBody
                    raw={raw}
                    previousRaw={previousRaw}
                    hasPrevious={previousRequest !== undefined}
                    detail={detail}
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
        if (pane === 'bytes') return <BytesBody detail={detail} />;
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
                    {onToggleMaximize === undefined ? null : (
                        <button
                            type="button"
                            data-detail-maximize
                            onClick={onToggleMaximize}
                            title={maximized ? '还原抽屉宽度' : '最大化抽屉显示'}
                            className="ml-auto shrink-0 rounded border border-border px-1.5 py-0.5 text-xs text-muted-foreground hover:text-foreground"
                        >
                            {maximized ? '还原' : '最大化'}
                        </button>
                    )}
                    <span
                        className={
                            onToggleMaximize === undefined
                                ? 'ml-auto shrink-0 tabular-nums text-muted-foreground'
                                : 'shrink-0 tabular-nums text-muted-foreground'
                        }
                    >
                        {ms(row.durationMs)}
                    </span>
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
            {/* 「差异」页签的编辑器要自己撑满并内部滚（外面不能再 overflow-auto，否则高度是内容高度、
                编辑器不会滚）；其余页签仍是整页滚动 */}
            <div
                className={
                    pane === 'diff'
                        ? 'flex min-h-0 flex-1 flex-col overflow-hidden px-3 py-2'
                        : 'min-h-0 flex-1 overflow-auto px-3 py-2'
                }
            >
                {bodyOf()}
            </div>
        </div>
    );
}

const DETAIL_WIDTH_DEFAULT = 672; // 42rem（原 sm:max-w-2xl）
const DETAIL_WIDTH_MIN = 360;

/**
 * 右侧详情抽屉（执行 / debug 共用）：可拖左边缘改宽 + 最大化。
 *
 * 2026-12-23 用户：「差异 view 应该可以最大化和可以拖动左边改宽度」——
 * 抽屉原宽固定 42rem，长行（system 信封 / 多行工具结果）要横向滚；
 * 拖左边缘自己定宽，最大化时铺满窗口。宽度 / 最大化状态在切行之间保留。
 */
export function RowDetailSheet({
    activeKey,
    row,
    turnId,
    previousRequest,
    onClose,
}: {
    activeKey: string | null;
    row: LedgerRow | undefined;
    turnId: string | undefined;
    previousRequest: { turnId: string; seq: number } | undefined;
    onClose: () => void;
}): React.JSX.Element {
    const [width, setWidth] = React.useState(DETAIL_WIDTH_DEFAULT);
    const [maximized, setMaximized] = React.useState(false);
    const drag = React.useRef<{ pointerId: number; startX: number; startWidth: number } | null>(null);

    const onPointerDown = (event: React.PointerEvent<HTMLDivElement>): void => {
        if (event.button !== 0) return;
        event.preventDefault();
        try {
            event.currentTarget.setPointerCapture(event.pointerId);
        } catch {
            // 某些环境（合成事件 / 旧浏览器）不支持捕获：不阻断拖动
        }
        const startWidth = maximized ? window.innerWidth : Math.min(width, window.innerWidth);
        drag.current = { pointerId: event.pointerId, startX: event.clientX, startWidth };
        setMaximized(false);
    };
    const onPointerMove = (event: React.PointerEvent<HTMLDivElement>): void => {
        const state = drag.current;
        if (state === null || state.pointerId !== event.pointerId) return;
        const next = state.startWidth + (state.startX - event.clientX);
        setWidth(Math.max(DETAIL_WIDTH_MIN, Math.min(window.innerWidth, Math.round(next))));
    };
    const endDrag = (event: React.PointerEvent<HTMLDivElement>): void => {
        if (drag.current?.pointerId === event.pointerId) drag.current = null;
    };

    return (
        <Sheet
            open={row !== undefined}
            modal={false}
            onOpenChange={(next) => {
                if (!next) onClose();
            }}
        >
            <SheetContent
                side="right"
                hideOverlay
                className="gap-0 p-0 data-[side=right]:w-full data-[side=right]:sm:max-w-none"
                style={{ width: maximized ? '100vw' : `${String(width)}px`, maxWidth: '100vw' }}
            >
                <div
                    data-detail-resize
                    role="separator"
                    aria-orientation="vertical"
                    aria-label="拖动调整详情宽度"
                    title="拖动调整宽度"
                    className="absolute inset-y-0 left-0 z-50 w-1.5 cursor-col-resize bg-transparent hover:bg-primary/30"
                    style={{ touchAction: 'none' }}
                    onPointerDown={onPointerDown}
                    onPointerMove={onPointerMove}
                    onPointerUp={endDrag}
                    onPointerCancel={endDrag}
                />
                {row === undefined || turnId === undefined ? null : (
                    <RowDetail
                        key={activeKey ?? ''}
                        row={row}
                        turnId={turnId}
                        previousRequest={previousRequest}
                        maximized={maximized}
                        onToggleMaximize={() => setMaximized((value) => !value)}
                    />
                )}
            </SheetContent>
        </Sheet>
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
     * 为什么从行序推、不读属性：步号只落在 `diy.step` 那根 span 上，而账本不展示 step 行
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

/**
 * 「差异」页签的**上一步请求**（基线）：同轮前一次请求；
 * 本步是这一轮的第 1 次时，退到上一轮（更老的那一轮）最后一次请求 ——
 * 否则一轮只发一次请求的对话里，差异页永远只有单栏、没有比较。
 * `turns` 是**新→旧**（与 `ledgerEntriesOf` 同一份输入）。
 */
export function previousRequestOf(
    turns: readonly LedgerTurn[],
    turnId: string,
    row: LedgerRow,
): { turnId: string; seq: number } | undefined {
    if (row.kind !== 'request' || row.requestIndex === undefined) return undefined;
    const at = turns.findIndex((turn) => turn.turnId === turnId);
    if (at < 0) return undefined;
    if (row.requestIndex >= 2) return { turnId, seq: row.requestIndex - 1 };
    for (let index = at + 1; index < turns.length; index += 1) {
        const older = turns[index]!;
        let last: number | undefined;
        for (const candidate of older.rows) {
            if (candidate.kind !== 'request' || candidate.requestIndex === undefined) continue;
            if (last === undefined || candidate.requestIndex > last) last = candidate.requestIndex;
        }
        if (last !== undefined) return { turnId: older.turnId, seq: last };
    }
    return undefined;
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
            // 步 = 第几次主模型请求；看图请求（vision）是工具里的辅助调用，不占步号
            if (row.kind === 'request') step += 1;
            entries.push({
                turnId: turn.turnId,
                turnNumber,
                ...(step === 0 || row.kind === 'vision' ? {} : { stepNumber: step }),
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
    if (key === 'ttfb') return num(attrs['diy.llm.ttfb_ms']) ?? null;
    // 体量 = 三段之和：只按 messages 排会漏掉「工具定义突然变大」这种膨胀（真机上 tools 有 32KB）
    const parts = ['diy.request.system_bytes', 'diy.request.tools_bytes', 'diy.request.messages_bytes']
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
    vision: '看图请求',
    tool: '工具',
    compact: '压缩',
    // debug 树表的 step 节点（执行表不展示它，只在这里用）
    step: '步骤',
};

/** chip 的顺序 = 发生频率从高到低（人最常想只看模型请求） */
const KIND_ORDER: readonly RowKind[] = ['request', 'vision', 'tool', 'user', 'compact', 'turn'];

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
export interface LedgerColumn {
    /** 稳定 id（列宽状态 / 拖拽 / 紧凑列宽都用它，不靠 label） */
    readonly id: string;
    /** 可排序列才有 key；「类型」「内容」是纯展示列 */
    readonly key?: LedgerSortKey;
    readonly label: string;
    readonly align: 'left' | 'right';
    /** 这一列自己的类名（宽度 / 等宽数字 / 弱化色）；缺省按内容撑 */
    readonly className?: string;
    /** 表头悬浮说明 —— 口径容易混的列必须写清 */
    readonly hint?: string;
}

/**
 * 列顺序（2026-12-19 用户给定）：
 *  类型 / 时间 / 轮 / 步 / 花费 / 内容 / tok 入 / tok 出 / 首字耗时 / 总耗时 / 字节数
 *
 * 与上一版的差别：类型拉到最前、花费提到内容前、换名（时刻→时间 / 首字→首字耗时 /
 * 耗时→总耗时 / 体量→字节数），去掉「轮耗时」列（轮总时长仍在抽屉顶部与轮头行）。
 */
export const COLUMNS: readonly LedgerColumn[] = [
    { id: 'type', label: '类型', align: 'left' },
    { id: 'at', key: 'at', label: '时间', align: 'left', className: 'tabular-nums text-muted-foreground' },
    { id: 'turn', key: 'turn', label: '轮', align: 'right', className: 'tabular-nums' },
    { id: 'step', key: 'step', label: '步', align: 'right', className: 'tabular-nums' },
    { id: 'cost', key: 'cost', label: '花费', align: 'right', className: 'tabular-nums', hint: COST_BASIS_HINT },
    { id: 'content', label: '内容', align: 'left' },
    { id: 'input', key: 'input', label: 'tok 入', align: 'right', className: 'tabular-nums' },
    { id: 'output', key: 'output', label: 'tok 出', align: 'right', className: 'tabular-nums' },
    { id: 'ttfb', key: 'ttfb', label: '首字耗时', align: 'right', className: 'tabular-nums', hint: '首字节延迟' },
    { id: 'duration', key: 'duration', label: '总耗时', align: 'right', className: 'tabular-nums', hint: '这一行自己花了多久' },
    {
        id: 'bytes',
        key: 'bytes',
        label: '字节数',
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
    at: '时间',
    turn: '轮',
    step: '步',
    duration: '总耗时',
    turnDuration: '轮耗时',
    input: 'tok 入',
    output: 'tok 出',
    cost: '花费',
    ttfb: '首字耗时',
    bytes: '字节数',
};

/** 列宽表：列 id → 像素宽 */
export type ColumnWidths = Readonly<Record<string, number>>;

/** 缺省列宽（全部列都有，拖拽 / 紧凑模式都在这基础上改） */
export const DEFAULT_COLUMN_WIDTHS: ColumnWidths = {
    type: 128,
    at: 84,
    turn: 56,
    step: 56,
    cost: 92,
    content: 360,
    input: 92,
    output: 92,
    ttfb: 96,
    duration: 92,
    bytes: 96,
};

/** 宽度取不到时的兜底 */
function widthOf(widths: ColumnWidths, column: LedgerColumn): number {
    return widths[column.id] ?? DEFAULT_COLUMN_WIDTHS[column.id] ?? 80;
}

/** 整张表的总宽（colgroup 的 width 之和） */
export function totalWidthOf(widths: ColumnWidths): number {
    return COLUMNS.reduce((sum, column) => sum + widthOf(widths, column), 0);
}

/** 一列在紧凑模式下的最小宽度（表头 / 单元格文字量测 + 内边距） */
export function compactColumnWidths(
    entries: readonly LedgerEntry[],
    options: { treeIndentPx?: number } = {},
): ColumnWidths {
    const widths: Record<string, number> = {};
    for (const column of COLUMNS) {
        let max = measureTextWidth(column.label) + 28;
        for (const entry of entries) {
            const text = columnTextOf(entry, column.id);
            const extra = column.id === 'type' ? (options.treeIndentPx ?? 0) + 20 : 0;
            max = Math.max(max, measureTextWidth(text) + 24 + extra);
        }
        widths[column.id] = Math.max(44, Math.ceil(max));
    }
    return widths;
}

let measureCanvas: CanvasRenderingContext2D | null | undefined;

/** 量文字宽：浏览器里用 canvas（与正文同为 12px），测试环境（无 DOM）按字数估算 */
function measureTextWidth(text: string): number {
    if (measureCanvas === undefined) {
        if (typeof document === 'undefined') measureCanvas = null;
        else measureCanvas = document.createElement('canvas').getContext('2d');
    }
    if (measureCanvas === null || measureCanvas === undefined) return text.length * 7;
    measureCanvas.font = '12px system-ui, sans-serif';
    return measureCanvas.measureText(text).width;
}

/** 某一格要显示的文字（量宽 + 紧凑模式用；与 `LedgerCells` 同一套取值） */
export function columnTextOf(entry: LedgerEntry, columnId: string): string {
    const row = entry.row;
    const metricOf = (key: string): string | undefined => row.metrics.find((metric) => metric.key === key)?.text;
    const time = row.at.length >= 19 ? row.at.slice(11, 19) : row.at;
    const tokensIn = num(row.attrs['gen_ai.usage.input_tokens']);
    const tokensOut = num(row.attrs['gen_ai.usage.output_tokens']);
    const bytes = ['diy.request.system_bytes', 'diy.request.tools_bytes', 'diy.request.messages_bytes']
        .map((name) => num(row.attrs[name]))
        .filter((value): value is number => value !== undefined);
    if (columnId === 'type') {
        return `${row.title}${row.live === true ? ' 运行中' : ''}${row.failed ? ' 失败' : ''}`;
    }
    if (columnId === 'at') return time;
    if (columnId === 'turn') return String(entry.turnNumber);
    if (columnId === 'step') return entry.stepNumber === undefined ? '—' : String(entry.stepNumber);
    if (columnId === 'cost') return metricOf('cost') ?? '—';
    if (columnId === 'content') {
        // 只按副标题量宽：增量徒标是次要信息（已被 truncate），算进去会把内容列撞得很宽（真机 738px）
        return row.subtitle ?? '—';
    }
    if (columnId === 'input') return tokensIn === undefined ? '—' : String(tokensIn);
    if (columnId === 'output') return tokensOut === undefined ? '—' : String(tokensOut);
    if (columnId === 'ttfb') return metricOf('ttfb') ?? '—';
    if (columnId === 'duration') return ms(row.durationMs);
    if (columnId === 'bytes') {
        return bytes.length === 0 ? '—' : kb(bytes.reduce((sum, value) => sum + value, 0));
    }
    return '';
}

/**
 * 表头的一个单元格：排序按钮（可排序列）+ 右边缘的拖拽改宽手柄。
 *
 * 拖拽的宽度回调由外层给（`onWidthChange`）；不给就只有表头、不能拖（SSR / 测试）。
 */
function ColumnHead({
    column,
    width,
    onWidthChange,
    sort,
    onSortChange,
}: {
    column: LedgerColumn;
    width: number;
    onWidthChange?: (id: string, width: number) => void;
    sort?: LedgerSort;
    onSortChange?: (next: LedgerSort) => void;
}): React.JSX.Element {
    const sortable = sort !== undefined && onSortChange !== undefined && column.key !== undefined;
    const active = sortable && sort.key === column.key;
    const toggle = (): void => {
        if (!sortable || sort === undefined || onSortChange === undefined || column.key === undefined) return;
        onSortChange(active ? { key: column.key, desc: !sort.desc } : { key: column.key, desc: false });
    };
    const onPointerDown = (event: React.PointerEvent<HTMLSpanElement>): void => {
        if (onWidthChange === undefined) return;
        event.preventDefault();
        event.stopPropagation();
        const startX = event.clientX;
        const startWidth = width;
        const move = (e: PointerEvent): void => {
            onWidthChange(column.id, Math.max(40, Math.round(startWidth + e.clientX - startX)));
        };
        const up = (): void => {
            window.removeEventListener('pointermove', move);
            window.removeEventListener('pointerup', up);
            window.removeEventListener('pointercancel', up);
        };
        window.addEventListener('pointermove', move);
        window.addEventListener('pointerup', up);
        window.addEventListener('pointercancel', up);
    };
    return (
        <TableHead
            style={{ width: `${String(width)}px` }}
            className={`relative ${column.align === 'left' ? 'text-left' : 'text-right'} text-xs`}
            aria-sort={sortable ? (active ? (sort?.desc === true ? 'descending' : 'ascending') : 'none') : undefined}
            title={column.hint}
        >
            {sortable ? (
                <button
                    type="button"
                    onClick={toggle}
                    className={`inline-flex items-center gap-1 ${active ? 'text-foreground' : 'text-muted-foreground hover:text-foreground'}`}
                    title={`按${column.label}排序${column.hint === undefined ? '' : ` · ${column.hint}`}`}
                >
                    {column.label}
                    {active ? (
                        sort?.desc === true ? (
                            <ArrowDown className="size-3" />
                        ) : (
                            <ArrowUp className="size-3" />
                        )
                    ) : (
                        <ChevronsUpDown className="size-3 opacity-40" />
                    )}
                </button>
            ) : (
                column.label
            )}
            {onWidthChange === undefined ? null : (
                <span
                    role="separator"
                    aria-orientation="vertical"
                    aria-label={`拖动调整${column.label}列宽`}
                    title="拖动改列宽"
                    onPointerDown={onPointerDown}
                    className="absolute top-0 right-0 z-10 h-full w-1.5 cursor-col-resize touch-none select-none hover:bg-border"
                />
            )}
        </TableHead>
    );
}

/** 表头（执行表与 debug 树表共用；给 sort 就有排序按钮，给 onWidthChange 就能拖拽改宽） */
export function LedgerHead({
    widths,
    onWidthChange,
    sort,
    onSortChange,
}: {
    widths: ColumnWidths;
    onWidthChange?: (id: string, width: number) => void;
    sort?: LedgerSort;
    onSortChange?: (next: LedgerSort) => void;
}): React.JSX.Element {
    return (
        <TableHeader className="sticky top-0 z-10 bg-background">
            <TableRow>
                {COLUMNS.map((column) => (
                    <ColumnHead
                        key={column.id}
                        column={column}
                        width={widthOf(widths, column)}
                        {...(onWidthChange === undefined ? {} : { onWidthChange })}
                        {...(sort === undefined ? {} : { sort })}
                        {...(onSortChange === undefined ? {} : { onSortChange })}
                    />
                ))}
            </TableRow>
        </TableHeader>
    );
}

/** 配合 `table-fixed` 的 colgroup（列宽真的按 widths 走，不全靠内容撑） */
export function LedgerColgroup({ widths }: { widths: ColumnWidths }): React.JSX.Element {
    return (
        <colgroup>
            {COLUMNS.map((column) => (
                <col key={column.id} style={{ width: `${String(widthOf(widths, column))}px` }} />
            ))}
        </colgroup>
    );
}

/**
 * 一行的 12 个单元格（列顺序 = `COLUMNS`）。
 *
 * 执行表与 debug 树表**共用这一份**（2026-12-19 用户：「把执行里的那些字段和数据也放到 debug 里」）——
 * 两页各写一套单元格，列名 / 口径迟早对不上。树表只是多一个 `tree` 参数（缩进 + 折叠钮）。
 */
export function LedgerCells({
    entry,
    tree,
}: {
    entry: LedgerEntry;
    tree?: {
        depth: number;
        hasChildren: boolean;
        collapsed: boolean;
        onToggle: () => void;
    };
}): React.JSX.Element {
    const row = entry.row;
    const metricOf = (key: string): string | undefined => row.metrics.find((metric) => metric.key === key)?.text;
    const bytes = ['diy.request.system_bytes', 'diy.request.tools_bytes', 'diy.request.messages_bytes']
        .map((name) => num(row.attrs[name]))
        .filter((value): value is number => value !== undefined);
    const time = row.at.length >= 19 ? row.at.slice(11, 19) : row.at;
    // tok 拆两列（用户 2026-12-12）：直读 attrs，不用原来那条 `入→出` 的拼串
    const tokensIn = num(row.attrs['gen_ai.usage.input_tokens']);
    const tokensOut = num(row.attrs['gen_ai.usage.output_tokens']);
    // 列顺序 = `COLUMNS`：类型 / 时间 / 轮 / 步 / 花费 / 内容 / tok 入 / tok 出 / 首字耗时 / 总耗时 / 字节数
    return (
        <>
            <TableCell className="overflow-hidden">
                <span
                    className="flex items-center gap-1"
                    style={tree === undefined ? undefined : { paddingLeft: `${String(tree.depth * 14)}px` }}
                >
                    {tree === undefined ? null : tree.hasChildren ? (
                        <Button
                            variant="ghost"
                            size="icon-sm"
                            className="size-5 shrink-0"
                            aria-label={tree.collapsed ? `展开 ${row.title}` : `折叠 ${row.title}`}
                            onClick={(event) => {
                                event.stopPropagation();
                                tree.onToggle();
                            }}
                        >
                            {tree.collapsed ? (
                                <ChevronRight className="size-3" />
                            ) : (
                                <ChevronDown className="size-3" />
                            )}
                        </Button>
                    ) : (
                        <span className="inline-block size-5 shrink-0" aria-hidden="true" />
                    )}
                    <span className={`shrink-0 rounded px-1 py-0.5 ${tagClassOf(row.kind)}`}>{row.title}</span>
                    {row.live === true ? (
                        <span className="ml-1 animate-pulse text-primary">运行中</span>
                    ) : null}
                    {row.failed ? <span className="ml-1 text-destructive">失败</span> : null}
                </span>
            </TableCell>
            <TableCell className="overflow-hidden tabular-nums text-muted-foreground">{time}</TableCell>
            <TableCell className="overflow-hidden text-right tabular-nums">{entry.turnNumber}</TableCell>
            {/* 步号 = 这一轮的第几次模型请求（轮首那条压缩还没进任何一步 → `—`，不硬凑 0） */}
            <TableCell className="overflow-hidden text-right tabular-nums text-muted-foreground">
                {entry.stepNumber === undefined ? '—' : entry.stepNumber}
            </TableCell>
            <TableCell
                className="overflow-hidden text-right tabular-nums"
                title={costBasisOf(row.attrs)}
            >
                {metricOf('cost') ?? '—'}
            </TableCell>
            {/* 「内容」是有界的那一列：宽度由列宽控制（不靠 max-w 撑） */}
            <TableCell className="overflow-hidden">
                <span className="flex min-w-0 items-center gap-2">
                    <span className="min-w-0 truncate text-muted-foreground">{row.subtitle ?? '—'}</span>
                    {row.deltaBadge === undefined ? null : (
                        <span className="shrink-0 truncate text-xs text-muted-foreground opacity-70">
                            较上一步 {row.deltaBadge}
                        </span>
                    )}
                </span>
            </TableCell>
            <TableCell className="overflow-hidden text-right tabular-nums">
                {tokensIn === undefined ? '—' : tokensIn}
            </TableCell>
            <TableCell className="overflow-hidden text-right tabular-nums">
                {tokensOut === undefined ? '—' : tokensOut}
            </TableCell>
            <TableCell className="overflow-hidden text-right tabular-nums">{metricOf('ttfb') ?? '—'}</TableCell>
            {/* 总耗时 = 这一行自己花了多久（轮总时长在抽屉顶部有） */}
            <TableCell className="overflow-hidden text-right tabular-nums">{ms(row.durationMs)}</TableCell>
            <TableCell className="overflow-hidden text-right tabular-nums">
                {bytes.length === 0 ? '—' : kb(bytes.reduce((sum, value) => sum + value, 0))}
            </TableCell>
        </>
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
            <LedgerCells entry={entry} />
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
    widths = DEFAULT_COLUMN_WIDTHS,
    onWidthChange,
}: {
    entries: readonly LedgerEntry[];
    sort: LedgerSort;
    onSortChange: (next: LedgerSort) => void;
    selectedKey: string | null;
    onOpen: (key: string) => void;
    rowRefOf?: (key: string) => (element: HTMLTableRowElement | null) => void;
    /** 列宽（拖拽 / 自动列宽都在这一份上改）；缺省 = `DEFAULT_COLUMN_WIDTHS` */
    widths?: ColumnWidths;
    onWidthChange?: (id: string, width: number) => void;
}): React.JSX.Element {
    return (
        // 装不下就横向滚（用户 2026-12-12「表格宽度过宽，给左右滚动条」）
        // 表是 `table-fixed` + colgroup：列宽由 widths 决定（2026-12-19 可拖拽改宽 / 自动列宽）。
        <div className="min-w-0 overflow-x-auto">
            <Table
                className="table-fixed"
                style={{ width: `${String(totalWidthOf(widths))}px` }}
            >
                <LedgerColgroup widths={widths} />
                <LedgerHead
                    widths={widths}
                    {...(onWidthChange === undefined ? {} : { onWidthChange })}
                    sort={sort}
                    onSortChange={onSortChange}
                />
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
                if (!res.ok) {
                    if (alive) setFailed(`HTTP ${String(res.status)}`);
                    return undefined;
                }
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
                        str(span.attrs?.['diy.room.id']) === chatId,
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
            if (!alive) return;
            if (event.kind === 'ready') {
                // 重连 / 流重开：补拉快照 + 请求账（断线期间结束的 span / 写库的请求账只能靠重拉）
                void load();
                void loadRequests();
                return;
            }
            if (event.kind !== 'trace') return;
            const span = event.span as RecentSpan;
            setSpans((current) => mergeSpans([span], current));
            // 请求 span 结束 / 整轮收尾时，DB 的请求账可能刚写完：稍等一拍刷新（防与落库抢先后）
            if (span.name === 'diy.llm.request' || span.name === 'diy.turn') {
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
    /** 列宽（2026-12-19 用户：表头可拖拽改宽 + 「自动列宽」按钮按内容最小需求收紧） */
    const [widths, setWidths] = React.useState<ColumnWidths>(DEFAULT_COLUMN_WIDTHS);
    const setColumnWidth = React.useCallback((id: string, width: number): void => {
        setWidths((current) => ({ ...current, [id]: width }));
    }, []);
    const allEntries = React.useMemo(() => sortLedgerEntries(ledgerEntriesOf(turns), sort), [turns, sort]);
    const availableKinds = React.useMemo(() => kindsOf(allEntries), [allEntries]);
    const entries = React.useMemo(() => filterEntriesByKind(allEntries, kinds), [allEntries, kinds]);
    const activeEntry = React.useMemo(
        () => entries.find((entry) => keyOfEntry(entry) === selectedKey),
        [entries, selectedKey],
    );
    const previousRequest = React.useMemo(
        () =>
            activeEntry === undefined
                ? undefined
                : previousRequestOf(turns, activeEntry.turnId, activeEntry.row),
        [turns, activeEntry],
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
                    <Button
                        variant="ghost"
                        size="sm"
                        className="ml-1 h-6 px-1.5 text-xs text-muted-foreground"
                        onClick={() => {
                            setWidths(compactColumnWidths(entries));
                        }}
                        title="按内容的最小需求自动收紧列宽（紧凑模式）"
                    >
                        自动列宽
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
                                widths={widths}
                                onWidthChange={setColumnWidth}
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
            <RowDetailSheet
                activeKey={selectedKey}
                row={activeEntry?.row}
                turnId={activeEntry?.turnId}
                previousRequest={previousRequest}
                onClose={close}
            />
        </div>
    );
}
