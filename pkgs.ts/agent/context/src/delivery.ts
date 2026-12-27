// src/shared/context/delivery.ts
// 🎯 一轮请求的**投递内容**（真发与预览的唯一构造入口，纯函数）。
//
// 为什么必须同源：预览的全部价值就是"看到的就是会发出去的"。真发（local-agent 的 runTurn）
// 与预览（ctxlab 页）都调本文件 —— 同一份 globals、同一套渲染，于是两边逐字节相同；
// 任何"预览另算一份"的写法都会让两边慢慢漂移。
//
// 信封形状（2026-12-27 用户裁，wire rev 4）：
//   `system.text` = **顶层单元（provider 键）→ {help?, vars}** 的一份紧凑 JSON，放 streamText 的
//   system 参数；之后任何变化都只追加一条 user 增量（`controlDeltaDelivery`），不重写已发出的 system。
//   system 是**段首快照**（只有换段才重建：压缩 / 工具定义变 / 策略切换），段内逐字不变 ——
//   前缀缓存命中靠它。

import { project as projectTree } from './projection.js';
import { applyFacts, createTree, setPlaces } from './reducer.js';
import { controlDeltaEnvelope, dataText, envelopeParts } from './envelope.js';
import type { Updates } from './updates.js';
import type { SchemaDoc } from './schema/schema-doc.js';
import { WIRE_VERSION } from './wire.js';
import { parsePath } from './path.js';
import type { ContextFact, ContextPath, ContextTreeState } from './types.js';
import { emptyCursor } from './projection.js';

/** 一份投递内容（信封里的一段） */
export interface DeliveryPart {
    places: ContextPath[];
    text: string;
    bytes: number;
    /**
     * path → 该 path 在 `text` 里的行号区间（1 基闭区间）。
     * 与 text 出自同一次渲染（`emitJsonTraced`），故高亮/滚动一定指得准。
     */
    lines: Record<ContextPath, { from: number; to: number }>;
}

/**
 * 一轮请求的投递（真发用它发；预览用它显示；快照把它记下来给 diff 用）。
 *
 * 文本形态 = **单元节点信封**（见 envelope.ts）：`text` = 一份紧凑 JSON（顶层 = provider 键，
 * 每单元 `{help?, vars}`）。轮中途/跨轮的变化由 `controlDeltaDelivery` 按单元现造。
 */
export interface Delivery {
    tree: ContextTreeState;
    /** 信封全文（各单元 `{help?, vars}`）→ 放 `streamText` 的 system 参数 */
    text: DeliveryPart;
    /** 分节渲染（呈现策略用）：只看 help 的部分 / 只看 vars 的部分 */
    help: DeliveryPart;
    vars: DeliveryPart;
    /** 纯数据部分（只有 vars，不带 help）—— golden 比对与调试用 */
    data: DeliveryPart;
    wireVersion: string;
}

const byteLen = (s: string): number => new TextEncoder().encode(s).length;

/** 把单元节点对象（顶层 = provider 键）灌成一棵 Context Tree（每个顶层键一条事实） */
export function treeOfGlobals(globals: Record<string, unknown>): ContextTreeState {
    void emptyCursor;
    let tree = createTree(WIRE_VERSION);
    const facts: ContextFact[] = Object.entries(globals).map(([k, v]) => ({
        type: 'patch' as const,
        path: k,
        op: 'set' as const,
        value: v,
    }));
    tree = applyFacts(tree, facts).state;
    return tree;
}

/** path 在对象里是否真的存在（undefined 视为不存在） */
function hasPath(root: unknown, p: ContextPath): boolean {
    const segs = parsePath(p);
    if (segs === null) return false;
    let cur: unknown = root;
    for (const seg of segs) {
        if (cur === null || typeof cur !== 'object') return false;
        if (Array.isArray(cur)) {
            const i = Number(seg);
            if (!Number.isInteger(i) || i < 0 || i >= cur.length) return false;
            cur = cur[i];
            continue;
        }
        if (!(seg in (cur as Record<string, unknown>))) return false;
        cur = (cur as Record<string, unknown>)[seg];
    }
    return cur !== undefined;
}

/** 把一个 provider 的（值 + help）拼成它的单元节点：`{help?, vars}`（都没有 = 单元缺席） */
export function unitNodeOf(vars: unknown, help: SchemaDoc | undefined): Record<string, unknown> | undefined {
    const hasVars = vars !== undefined && vars !== null;
    if (!hasVars && help === undefined) return undefined;
    return {
        ...(help === undefined ? {} : { help }),
        ...(hasVars ? { vars } : {}),
    };
}

/** 把 provider 的值 + help 拼成单元节点对象（顶层 = provider 键） */
export function unitNodesOf(
    globals: Record<string, unknown>,
    helps: Record<string, SchemaDoc>,
): Record<string, unknown> {
    const keys = [...new Set([...Object.keys(globals), ...Object.keys(helps)])].sort();
    const nodes: Record<string, unknown> = {};
    for (const key of keys) {
        const node = unitNodeOf(globals[key], helps[key]);
        if (node !== undefined) nodes[key] = node;
    }
    return nodes;
}

/**
 * 构造一轮投递（**真发与预览的唯一入口**）。
 *
 * 单元 = 顶层 provider 键（缺省）或调用方给的 places（map 型节按 key 拆子单元时用）。
 * place 必须在树上真的存在 —— 只看顶层键会把缺席的单元留成空壳 ⇒ 每步 diff 报噪声（砸缓存）。
 */
export function buildDelivery(
    globals: Record<string, unknown>,
    helps: Record<string, SchemaDoc> = {},
    units?: readonly ContextPath[],
): Delivery {
    const nodes = unitNodesOf(globals, helps);
    const candidates = units ?? Object.keys(nodes);
    const places = candidates.filter((p) => hasPath(nodes, p)).sort();

    let tree = treeOfGlobals(nodes);
    tree = setPlaces(tree, places);

    const env = envelopeParts(tree, places);

    const part = (p: ContextPath[], t: { text: string; lines: DeliveryPart['lines'] }): DeliveryPart => ({
        places: p,
        text: t.text,
        bytes: byteLen(t.text),
        lines: t.lines,
    });
    return {
        tree,
        text: part(places, env.combined),
        help: part(places, env.help),
        vars: part(places, env.vars),
        data: part(places, { text: dataText(tree, places), lines: {} }),
        wireVersion: WIRE_VERSION,
    };
}

/**
 * **本步增量**（`updates` 段）：单元名 → { causes?, changes }。
 *
 * 无变化（空对象）→ 空串（调用方跳过注入，不砸前缀缓存）。
 */
export function controlDeltaDelivery(updates: Updates): DeliveryPart {
    const r = controlDeltaEnvelope(updates);
    const places = Object.keys(updates).sort();
    return {
        places,
        text: r.text,
        bytes: byteLen(r.text),
        lines: r.lines,
    };
}

/** 调试用：确认投递与 project() 口径一致 */
export const deliveryProjection = (s: ContextTreeState) => projectTree(s, emptyCursor()).projection;
