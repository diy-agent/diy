// ui-rpc.ts —— 压缩包自己的 **UI RPC**：`compact.ui.*`
//
// 给 bot 读「上下文（压缩）面板实际展示什么」的语义快照 —— 自诊断 UI 问题不抓 DOM / 像素。
// 命名约定 `<namespace>.ui.<method>`：本包的命名空间 = `compact` ⇒ `compact.ui.contextPanel`。
//
// 依赖倒置：
//   · 本包只定义**契约**（schema）与纯的「数据 → 面板语义」映射（compactPanelSnapshot）；
//   · 数据从端口 `CompactUiPort` 注入（组合根实现）—— 本包不认识 store / actor / HTTP；
//   · 宿主（apps/diy）只做通用的 `defineUiRpc` 挂载，不列具体模块的 UI 方法。
//
// 「实际展示的值」口径与界面（entity-chat 的 ContextPanel / CostForecastChart）同一份：
//   · 信息区 = chat.sessions 的 stats（tokens / turns / windowTokens）+ 预算缺省；
//   · 预估   = chat.compactEstimate 同一份（TurnEngine.compactEstimate）；
//   · 柱状图 = /api/traces/requests 的行 → 每个请求一根柱（只取有金额的），末尾两根预估虚柱
//     的柱高按面板开关（默认有缓存）取单档。

import { RpcSchema, defineUiRpc } from '@diy-agent/rpc';
import type { UiRpcPiece } from '@diy-agent/rpc';
import { z } from 'zod';

/** 预估的两档金额（与 protocol 的 CompactCostForecast 同形；压缩包不依赖 protocol） */
export interface CompactUiCostForecast {
    tokens: number;
    cached?: number;
    uncached?: number;
}

/** 压缩预估（与 protocol 的 CompactEstimate 同形；由组合根从 chat.compactEstimate 同源注入） */
export interface CompactUiEstimate {
    tokens: number;
    retainedTokens: number;
    foldTokens: number;
    fixedTokens: number;
    noCompress: CompactUiCostForecast;
    compress: CompactUiCostForecast;
    after: CompactUiCostForecast;
    nextTokens: number;
}

/** 柱状图最多画多少根历史柱（与 ContextPanel/CostForecastChart 的 MAX_BARS 同值） */
export const COMPACT_UI_MAX_BARS = 32;

/** 面板拉历史请求的缺省条数（与 ContextPanel 的 `limit=300` 同值） */
export const COMPACT_UI_REQUEST_LIMIT = 300;

/** 操作区三个互斥 tab（顺序与界面同）：找回记忆 / 摘要 / 清零 */
export const COMPACT_UI_TABS = ['recall', 'summary', 'reset'] as const;

/** 面板一行会话（与 `chat.sessions` 的 SessionInfo 同源；只用面板展示的字段） */
export interface CompactUiSessionInfo {
    botId: string;
    name: string;
    modelKey: string;
    stats: {
        tokens: number;
        turns: number;
        /** 当前模型窗口（token）；未知 = 缺省 */
        windowTokens?: number;
        /** 压缩预算：手工压缩默认保留轮数 */
        budget?: { keepTurns: number };
    };
}

/** `agent_turn_requests` 的一行（与 `/api/traces/requests` 同源） */
export interface CompactUiRequestRow {
    id: number;
    at: number;
    cost: number | null;
    modelKey: string | null;
    kind: string;
    turn: number;
    step: number;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number | null;
    durationMs: number | null;
    status: string | null;
}

/** 组合根注入的数据端口（只读；依赖倒置的「被依赖方」） */
export interface CompactUiPort {
    /** 房间里的会话摘要（= `chat.sessions` 同源；u11 起可异步） */
    sessionsOf(chatId: string): readonly CompactUiSessionInfo[] | Promise<readonly CompactUiSessionInfo[]>;
    /** 压缩预估（= `chat.compactEstimate` 同源；只读、无副作用） */
    estimateOf(
        chatId: string,
        botId: string,
        options: { keepTurns: number; strategy: 'recall' | 'summary' },
    ): CompactUiEstimate | Promise<CompactUiEstimate>;
    /** 最近的模型请求行（= `/api/traces/requests` 同源；按发生顺序） */
    requestRowsOf(chatId: string, limit: number): readonly CompactUiRequestRow[] | Promise<readonly CompactUiRequestRow[]>;
}

/** 一根历史请求柱（与 ContextPanel 的 RequestCostPoint 同形） */
export interface CompactUiRequestPoint extends CompactUiRequestRow {
    cost: number;
}

/** 一根预估虚柱：按面板开关（useCached）取单档金额，另一档附在 other 供核对 */
export interface CompactUiForecastColumn {
    /** 这根柱对应的输入 tokens 估算 */
    tokens: number;
    /** 当前档金额（USD）；无价目 = 缺省 */
    value?: number;
    /** 另一档金额（USD）；无价目 = 缺省 */
    other?: number;
}

export interface CompactUiPanelInput {
    /** 房间 / 任务 id（chatId） */
    id: string;
    /** 哪个 bot 的会话；缺省 = 面板默认（第一个） */
    botId?: string;
    /** 滑条上的保留轮次；缺省 = 面板缺省（服务端预算） */
    keepTurns?: number;
    /** 压缩方式（tab）：`recall` 找回记忆（缺省）｜ `summary` 摘要 */
    strategy?: 'recall' | 'summary';
    /** 预估开关：true = 有缓存（缺省）/ false = 无缓存 */
    useCached?: boolean;
    /** 历史请求行拉多少（缺省 300） */
    limit?: number;
}

/** `compact.ui.contextPanel` 的回包：面板实际展示的值（语义快照） */
export interface CompactUiPanelSnapshot {
    chatId: string;
    botId: string;
    modelKey: string;
    /** 信息区（顶部占用行）：总占用 / 窗口 / 百分比 / 轮次 + 每 bot 一行 */
    info: {
        usedTokens: number;
        windowTokens?: number;
        percent?: number;
        turns: number;
        rows: Array<{
            botId: string;
            name: string;
            modelKey: string;
            tokens: number;
            turns: number;
            windowTokens?: number;
            percent?: number;
        }>;
    };
    /** 保留轮次滑条：value = 有效值，max = 上限（bot 当前轮数），default = 服务端预算 */
    keepTurns: { value: number; max: number; default: number };
    /** 操作区三个 tab 与当前选中的那个 */
    tabs: readonly ['recall', 'summary', 'reset'];
    tab: 'recall' | 'summary';
    /** 预估（与 chat.compactEstimate 同一份） */
    estimate: CompactUiEstimate;
    /** 柱状图：历史柱 + 末尾两根预估虚柱（按 useCached 取单档） */
    chart: {
        useCached: boolean;
        optionLabel: '找回记忆' | '摘要';
        maxBars: number;
        requests: CompactUiRequestPoint[];
        forecast: {
            compress: CompactUiForecastColumn;
            after: CompactUiForecastColumn;
        };
    };
}

/** 行 → 历史柱：只取有金额的，按 (at, id) 升序，留最近 MAX_BARS 根（与界面 `requestCostPoints` 同口径） */
export function compactRequestPoints(rows: readonly CompactUiRequestRow[]): CompactUiRequestPoint[] {
    return rows
        .flatMap((row) =>
            typeof row.cost === 'number' && Number.isFinite(row.cost) ? [{ ...row, cost: row.cost }] : [],
        )
        .sort((a, b) => a.at - b.at || a.id - b.id)
        .slice(-COMPACT_UI_MAX_BARS);
}

/** 纯映射：端口数据 + 面板选项 → 面板语义快照（不读写任何全局、可单测） */
export async function compactPanelSnapshot(
    port: CompactUiPort,
    input: CompactUiPanelInput,
): Promise<CompactUiPanelSnapshot> {
    const sessions = await port.sessionsOf(input.id);
    if (sessions.length === 0) throw new Error(`压缩面板：房间 ${input.id} 还没有会话`);
    const picked =
        input.botId === undefined ? sessions[0]! : sessions.find((session) => session.botId === input.botId);
    if (picked === undefined) throw new Error(`压缩面板：房间 ${input.id} 里没有 bot ${input.botId}`);

    const strategy = input.strategy === 'summary' ? 'summary' : 'recall';
    const summarize = strategy === 'summary';
    const useCached = input.useCached !== false;
    const usedTokens = sessions.reduce((sum, session) => sum + session.stats.tokens, 0);
    const windowTokens = picked.stats.windowTokens;
    const percent =
        windowTokens === undefined || windowTokens <= 0
            ? undefined
            : Math.round((usedTokens / windowTokens) * 100);

    const botTurns = sessions.reduce((max, session) => Math.max(max, session.stats.turns), 0);
    const maxKeep = Math.max(1, botTurns);
    const serverBudget = sessions[0]?.stats.budget?.keepTurns ?? 0;
    const keep = Math.min(maxKeep, input.keepTurns ?? serverBudget);

    const estimate = await port.estimateOf(input.id, picked.botId, { keepTurns: keep, strategy });
    const rows = await port.requestRowsOf(input.id, input.limit ?? COMPACT_UI_REQUEST_LIMIT);

    const columnOf = (forecast: CompactUiCostForecast): CompactUiForecastColumn => {
        const value = useCached ? (forecast.cached ?? forecast.uncached) : (forecast.uncached ?? forecast.cached);
        const other = useCached ? forecast.uncached : forecast.cached;
        return {
            tokens: forecast.tokens,
            ...(value === undefined ? {} : { value }),
            ...(other === undefined ? {} : { other }),
        };
    };

    return {
        chatId: input.id,
        botId: picked.botId,
        modelKey: picked.modelKey,
        info: {
            usedTokens,
            ...(windowTokens === undefined ? {} : { windowTokens }),
            ...(percent === undefined ? {} : { percent }),
            turns: picked.stats.turns,
            rows: sessions.map((session) => {
                const window = session.stats.windowTokens;
                return {
                    botId: session.botId,
                    name: session.name,
                    modelKey: session.modelKey,
                    tokens: session.stats.tokens,
                    turns: session.stats.turns,
                    ...(window === undefined ? {} : { windowTokens: window }),
                    ...(window === undefined || window <= 0
                        ? {}
                        : { percent: Math.round((session.stats.tokens / window) * 100) }),
                };
            }),
        },
        keepTurns: { value: keep, max: maxKeep, default: serverBudget },
        tabs: COMPACT_UI_TABS,
        tab: summarize ? 'summary' : 'recall',
        estimate,
        chart: {
            useCached,
            optionLabel: summarize ? '摘要' : '找回记忆',
            maxBars: COMPACT_UI_MAX_BARS,
            requests: compactRequestPoints(rows),
            forecast: {
                compress: columnOf(estimate.compress),
                after: columnOf(estimate.after),
            },
        },
    };
}

/** 压缩包的 UI RPC 契约：挂成 `<namespace>.ui.<method>`（namespace = compact） */
export const compactUiApi = RpcSchema.group({
    desc: '压缩面板的 UI RPC（compact.ui.*）：给 bot 读面板实际展示值（语义快照，非 DOM/像素）',
    children: {
        contextPanel: RpcSchema.unary({
            desc:
                '上下文（压缩）面板实际展示的值：占用行 / 保留轮次滑条 / 三个 tab / 预估两段成本 / ' +
                '柱状图（历史请求柱 + 两根预估虚柱，按 useCached 取单档）',
            input: {
                id: z.string().min(1).describe('房间 / 任务 id（chatId）'),
                botId: z.string().min(1).optional().describe('哪个 bot 的会话；缺省 = 面板默认（第一个）'),
                keepTurns: z
                    .number()
                    .int()
                    .min(0)
                    .optional()
                    .describe('滑条上的保留轮次；缺省 = 面板缺省（服务端预算）'),
                strategy: z.enum(['recall', 'summary']).optional().describe('压缩方式（tab）：recall 找回记忆（缺省）/ summary 摘要'),
                useCached: z.boolean().optional().describe('预估开关：true = 有缓存（缺省）/ false = 无缓存'),
                limit: z
                    .number()
                    .int()
                    .min(1)
                    .max(2000)
                    .optional()
                    .describe('历史请求行拉多少（缺省 300；柱状图最多 32 根）'),
            },
            output: z.unknown(),
        }),
    },
});

/**
 * 用注入的端口造一块 UI RPC 贡献（组合根调用；`defineUiRpc` 校验 namespace 格式）。
 *
 * 宿主拿到它只需通用挂载：`server.use({ prefix: 'diy', ...uiRpcMountOf(piece) })`，
 * 并 `withUiRpcs(diyApi, [piece])` 让 typed client / apiHelp 也看见 `compact.ui.*`。
 */
export function createCompactUiRpc(port: CompactUiPort): UiRpcPiece {
    return defineUiRpc({
        namespace: 'compact',
        ui: compactUiApi,
        handlers: {
            contextPanel: ({ input }) => compactPanelSnapshot(port, input),
        },
    });
}
