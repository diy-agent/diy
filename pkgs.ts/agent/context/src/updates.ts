// src/updates.ts
// 🎯 上下文变化 → `updates` 段（u37，2026-12-27 定案）：context 模块**自己**做通用深度 diff。
//
// 与 u34/u35 的「宿主注册 ChangePolicy 翻译器」不同：
//   · 不再有 provider 的 change-policy / 逐单元翻译职责 —— 只比「上次真发过的值」vs「当前值」；
//   · 输出按单元（顶层键）分组：updates: { <单元名>: { causes?, changes: [...] } }；
//   · change 三种：{ path, set } 值整体替换 / { path, delete: true } 删除 / { path, udiff } 文本行级 diff；
//   · 信号层（提前事件，只服务唤醒 / UI）只记 { path, cause, wake? }：step 边界按单元判净变化，
//     该单元真变了才把命中的 cause 去重挂到组上；净零变化整组不出现（也不带 cause）。
//
// 约定：本文件只放纯函数/纯类型，禁止 import node:*（renderer 会打进包）。

import { parsePath } from './path.js';
import { isPlainObject } from './tree.js';
import type { ContextPath } from './types.js';

/** path 段：对象键是 string，数组下标是 number（相对单元根） */
export type ChangeSegment = string | number;

/** 一条变化（三选一：set / delete / udiff；扁平形状便于 help 由 zod 派生、也便于模型读） */
export interface UpdateChange {
    /** 相对单元根的路径（空数组 = 单元根本身） */
    path: ChangeSegment[];
    /** 值整体替换为新值 */
    set?: unknown;
    /** true = 该路径被删除（键消失 / 数组元素去掉） */
    delete?: true;
    /** 文本的行级 unified diff（行数组；见 unifiedDiffLines） */
    udiff?: string[];
}

/** 一个单元的变化组 */
export interface UnitUpdate {
    /** 变化原因短句（来自信号层；去重；无信号 / 净零变化时省） */
    causes?: string[];
    changes: UpdateChange[];
}

/** `updates` 整段：单元名（顶层键）→ 该单元的变化组 */
export type Updates = Record<string, UnitUpdate>;

/**
 * 信号层（写点 / 操作点给的「什么变了、要不要唤醒」）：
 * 只用于唤醒 / UI；**内容不从这里进上下文** —— 内容一律由 step 边界的通用 diff 产出。
 */
export interface ChangeSignal {
    /** 单元级路径（如 `journal` / `batches['17']` / `task.modelKey`）；按根键归到单元 */
    path: ContextPath;
    /** 变化原因短句（可选；进对应单元的 `causes`，一条可盖该单元本次全部 diff 项） */
    cause?: string;
    /** 要不要唤醒空闲的 bot（默认 false：不唤醒、下一轮投递） */
    wake?: boolean;
}

const isArray = Array.isArray;

/** 严格深比较（JSON 值；对象键集合与值都相等才算等） */
export function deepEqual(a: unknown, b: unknown): boolean {
    if (a === b) return true;
    if (typeof a === 'number' && typeof b === 'number' && Number.isNaN(a) && Number.isNaN(b)) return true;
    if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
    if (isArray(a) || isArray(b)) {
        if (!isArray(a) || !isArray(b) || a.length !== b.length) return false;
        for (let i = 0; i < a.length; i++) if (!deepEqual(a[i], b[i])) return false;
        return true;
    }
    const ra = a as Record<string, unknown>;
    const rb = b as Record<string, unknown>;
    const ka = Object.keys(ra);
    const kb = Object.keys(rb);
    if (ka.length !== kb.length) return false;
    for (const k of ka) {
        if (!Object.prototype.hasOwnProperty.call(rb, k)) return false;
        if (!deepEqual(ra[k], rb[k])) return false;
    }
    return true;
}

/** udiff 行数上限（两边都超过就退回整值 set；避免大文档做 O(n*m) 的 LCS） */
const UDIFF_MAX_LINES = 1000;
/** 触发 udiff 的最短文本长度（短串行级 diff 不会比 set 小） */
const UDIFF_MIN_CHARS = 24;
/** hunk 上下文行数 */
const UDIFF_CONTEXT = 3;

type DiffOp = { kind: ' ' | '-' | '+'; line: string };

/** 行级 LCS diff（产出带前缀的操作序列；两边行数超上限返回 null） */
function diffLinesOf(a: readonly string[], b: readonly string[]): DiffOp[] | null {
    if (a.length > UDIFF_MAX_LINES || b.length > UDIFF_MAX_LINES) return null;
    const n = a.length;
    const m = b.length;
    const w = m + 1;
    const dp = new Int32Array((n + 1) * w);
    for (let i = n - 1; i >= 0; i--) {
        for (let j = m - 1; j >= 0; j--) {
            dp[i * w + j] =
                a[i] === b[j]
                    ? dp[(i + 1) * w + (j + 1)]! + 1
                    : Math.max(dp[(i + 1) * w + j]!, dp[i * w + (j + 1)]!);
        }
    }
    const ops: DiffOp[] = [];
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
        if (a[i] === b[j]) {
            ops.push({ kind: ' ', line: a[i]! });
            i++;
            j++;
        } else if (dp[(i + 1) * w + j]! >= dp[i * w + (j + 1)]!) {
            ops.push({ kind: '-', line: a[i]! });
            i++;
        } else {
            ops.push({ kind: '+', line: b[j]! });
            j++;
        }
    }
    while (i < n) ops.push({ kind: '-', line: a[i++]! });
    while (j < m) ops.push({ kind: '+', line: b[j++]! });
    return ops;
}

/**
 * 文本 → unified diff 行数组（`["@@ -旧起,行数 +新起,行数 @@", " 上下文行", "-删行", "+增行"]`）。
 * 改动太小 / diff 不比整值小 / 超行数上限 → 返回 null（调用方用 `set`）。
 */
export function unifiedDiffLines(prev: string, next: string): string[] | null {
    if (prev === next) return null;
    if (prev.length < UDIFF_MIN_CHARS && next.length < UDIFF_MIN_CHARS) return null;
    if (!prev.includes('\n') && !next.includes('\n')) return null;
    const ops = diffLinesOf(prev.split('\n'), next.split('\n'));
    if (ops === null) return null;
    // 找出变化位置，按上下文合并成 hunk 范围
    const changed: number[] = [];
    for (let k = 0; k < ops.length; k++) if (ops[k]!.kind !== ' ') changed.push(k);
    if (changed.length === 0) return null;
    const ranges: Array<[number, number]> = [];
    for (const idx of changed) {
        const start = Math.max(0, idx - UDIFF_CONTEXT);
        const end = Math.min(ops.length, idx + UDIFF_CONTEXT + 1);
        const last = ranges[ranges.length - 1];
        if (last !== undefined && start <= last[1]) last[1] = Math.max(last[1], end);
        else ranges.push([start, end]);
    }
    const out: string[] = [];
    for (const [start, end] of ranges) {
        let oldBefore = 0;
        let newBefore = 0;
        for (let k = 0; k < start; k++) {
            if (ops[k]!.kind !== '+') oldBefore++;
            if (ops[k]!.kind !== '-') newBefore++;
        }
        const slice = ops.slice(start, end);
        let oldCount = 0;
        let newCount = 0;
        for (const op of slice) {
            if (op.kind !== '+') oldCount++;
            if (op.kind !== '-') newCount++;
        }
        const oldStart = oldCount > 0 ? oldBefore + 1 : oldBefore;
        const newStart = newCount > 0 ? newBefore + 1 : newBefore;
        out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
        for (const op of slice) out.push(`${op.kind}${op.line}`);
    }
    // 只在小改划算时用 udiff（否则整值 set 更短）
    if (JSON.stringify(out).length >= JSON.stringify(next).length) return null;
    return out;
}

/**
 * 通用深 diff：把 prev → next 的变化写进 out（path 相对调用者给的单元根）。
 *
 * · 对象：按 key 递归（新增 → set，消失 → delete）
 * · 数组：按下标递归（追加 → set 新下标，缩短 → delete 尾部下标）
 * · 字符串：多行长文本小改 → udiff；否则 set
 * · 其余：值不等 → set；prev 无值 → set；next 无值 → delete
 */
export function diffValues(
    prev: unknown,
    next: unknown,
    path: ChangeSegment[],
    out: UpdateChange[],
): void {
    if (deepEqual(prev, next)) return;
    if (prev === undefined) {
        if (next !== undefined) out.push({ path, set: next });
        return;
    }
    if (next === undefined) {
        out.push({ path, delete: true });
        return;
    }
    if (isPlainObject(prev) && isPlainObject(next)) {
        const keys = [...new Set([...Object.keys(prev), ...Object.keys(next)])].sort();
        for (const key of keys) {
            diffValues(
                Object.prototype.hasOwnProperty.call(prev, key) ? prev[key] : undefined,
                Object.prototype.hasOwnProperty.call(next, key) ? next[key] : undefined,
                [...path, key],
                out,
            );
        }
        return;
    }
    if (isArray(prev) && isArray(next)) {
        const max = Math.max(prev.length, next.length);
        for (let i = 0; i < max; i++) {
            diffValues(i < prev.length ? prev[i] : undefined, i < next.length ? next[i] : undefined, [...path, i], out);
        }
        return;
    }
    if (typeof prev === 'string' && typeof next === 'string') {
        const udiff = unifiedDiffLines(prev, next);
        if (udiff !== null) {
            out.push({ path, udiff });
            return;
        }
    }
    out.push({ path, set: next });
}

/** signal.path 的单元根键（顶层键）；解析失败 → null */
function rootKeyOfPath(path: ContextPath): string | null {
    const segs = parsePath(path);
    return segs !== null && segs.length > 0 ? segs[0]! : null;
}

/** 某个单元根命中的 causes（去重、保序；忽略空串） */
function causesFor(root: string, signals: readonly ChangeSignal[] | undefined): string[] {
    if (signals === undefined || signals.length === 0) return [];
    const out: string[] = [];
    for (const signal of signals) {
        if (typeof signal.cause !== 'string' || signal.cause.trim() === '') continue;
        if (rootKeyOfPath(signal.path) !== root) continue;
        const cause = signal.cause.trim();
        if (!out.includes(cause)) out.push(cause);
    }
    return out;
}

/**
 * 两份「已投递的顶层值」对象 → `updates`。
 *
 * 单元 = 顶层键（`journal` / `batches` / `task` / `help` …）；**净零变化整组不出现**；
 * `causes` 只挂在真出了 diff 的单元上（信号命中同一单元根即算，不做叶子级匹配）。
 */
export function diffDelivered(
    prev: Record<string, unknown>,
    next: Record<string, unknown>,
    signals?: readonly ChangeSignal[],
): Updates {
    const roots = [...new Set([...Object.keys(prev), ...Object.keys(next)])].sort();
    const updates: Updates = {};
    for (const root of roots) {
        const changes: UpdateChange[] = [];
        diffValues(prev[root], next[root], [], changes);
        if (changes.length === 0) continue;
        const causes = causesFor(root, signals);
        updates[root] = { ...(causes.length > 0 ? { causes } : {}), changes };
    }
    return updates;
}
