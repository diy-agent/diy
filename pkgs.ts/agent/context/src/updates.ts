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

import { structuredPatch } from 'diff';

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
    /** 文本的行级 unified diff（行数组；见 unifiedDiffLines）。读入时也接受单个含 `\n` 的字符串（normalizeUdiff） */
    udiff?: string[] | string;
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

/** udiff 行数上限（两边都超过就退回整值 set；jsdiff 是 Myers O(ND)，这个上限只为防病态输入） */
const UDIFF_MAX_LINES = 5000;
/** 触发 udiff 的最短文本长度（短串行级 diff 不会比 set 小） */
const UDIFF_MIN_CHARS = 24;
/** hunk 上下文行数 */
const UDIFF_CONTEXT = 3;
/** jsdiff 的编辑距离 / 时长上限（病态输入不把 CPU 卡死） */
const UDIFF_MAX_EDIT = 20000;
/** 「文件末尾没有换行」的标记行（unified diff 标准；jsdiff 会产出） */
const NO_NEWLINE_MARK = '\\ No newline at end of file';

/**
 * 文本 → unified diff 行数组（`["@@ -旧起,行数 +新起,行数 @@", " 上下文行", "-删行", "+增行"]`）。
 * 改动太小 / diff 不比整值小 / 超行数上限 → 返回 null（调用方用 `set`）。
 *
 * 生成器是 jsdiff 的 `structuredPatch`（Myers O(ND) + `maxEditLength`），
 * 输出形状与手写版一致（行数组），模型侧无需跟着改。
 */
export function unifiedDiffLines(prev: string, next: string): string[] | null {
    if (prev === next) return null;
    if (prev.length < UDIFF_MIN_CHARS && next.length < UDIFF_MIN_CHARS) return null;
    if (!prev.includes('\n') && !next.includes('\n')) return null;
    if (prev.split('\n').length > UDIFF_MAX_LINES || next.split('\n').length > UDIFF_MAX_LINES) return null;
    const patch = structuredPatch('a', 'b', prev, next, '', '', {
        context: UDIFF_CONTEXT,
        maxEditLength: UDIFF_MAX_EDIT,
    });
    if (patch === undefined || patch.hunks.length === 0) return null;
    const out: string[] = [];
    for (const hunk of patch.hunks) {
        out.push(`@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`);
        out.push(...hunk.lines);
    }
    // 只在小改划算时用 udiff（否则整值 set 更短）
    if (JSON.stringify(out).length >= JSON.stringify(next).length) return null;
    return out;
}

/** udiff 的两种写法归一成行数组（行数组原样；含 `\n` 的字符串按行拆） */
export function normalizeUdiff(udiff: string | readonly string[]): string[] {
    return typeof udiff === 'string' ? udiff.split('\n') : [...udiff];
}

interface Hunk {
    oldStart: number;
    oldCount: number;
    newStart: number;
    newCount: number;
    lines: string[];
}

const HUNK_HEAD_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/** 解析行数组为若干 hunk（只认 `@@ … @@` 头；`\ No newline…` 标记原样带回） */
function parseHunks(lines: readonly string[]): Hunk[] | null {
    const hunks: Hunk[] = [];
    let cur: Hunk | null = null;
    for (const line of lines) {
        const m = HUNK_HEAD_RE.exec(line);
        if (m !== null) {
            cur = {
                oldStart: Number(m[1]),
                oldCount: m[2] === undefined ? 1 : Number(m[2]),
                newStart: Number(m[3]),
                newCount: m[4] === undefined ? 1 : Number(m[4]),
                lines: [],
            };
            hunks.push(cur);
            continue;
        }
        if (cur === null) return null; // 第一条不是 hunk 头 ⇒ 不是合法 udiff
        cur.lines.push(line);
    }
    return hunks.length > 0 ? hunks : null;
}

/**
 * 把一份 udiff 应用到 `prev` 上，得到新文本；对不上（上下文不匹配 / 格式坏）返回 null。
 *
 * 为什么要它：模型**读** udiff 不需要我们的应用器，但「diff 产出 → 应用回去 == 新值」
 * 是这条 wire 的正确性不变量（单测的 round-trip 与将来的回放 / 校验都要用）。
 */
export function applyUdiff(prev: string, udiff: string | readonly string[]): string | null {
    const hunks = parseHunks(normalizeUdiff(udiff));
    if (hunks === null) return null;
    const prevHasNl = prev.endsWith('\n');
    const src = prev === '' ? [] : (prevHasNl ? prev.slice(0, -1) : prev).split('\n');
    const out: string[] = [];
    let at = 0; // 已消费的 src 行数（0 基）
    // 「文件末尾没有换行」标记紧跟它所修饰的那一行：分别记旧 / 新侧
    let oldNoNl = false;
    let newNoNl = false;
    for (const hunk of hunks) {
        const start = hunk.oldCount === 0 ? hunk.oldStart : hunk.oldStart - 1;
        if (start < at || start > src.length) return null;
        out.push(...src.slice(at, start));
        at = start;
        for (let k = 0; k < hunk.lines.length; k++) {
            const line = hunk.lines[k]!;
            if (line === NO_NEWLINE_MARK) continue;
            const marked = hunk.lines[k + 1] === NO_NEWLINE_MARK;
            const tag = line[0];
            const body = line.slice(1);
            if (tag === ' ') {
                if (src[at] !== body) return null;
                out.push(src[at]!);
                at++;
                if (marked) oldNoNl = newNoNl = true;
            } else if (tag === '-') {
                if (src[at] !== body) return null;
                at++;
                if (marked) oldNoNl = true;
            } else if (tag === '+') {
                out.push(body);
                if (marked) newNoNl = true;
            } else {
                return null; // 未知行前缀
            }
        }
    }
    out.push(...src.slice(at));
    // 新文本是否以换行结尾：新侧被标了 no-newline → 不加；旧侧被标了 → 加上；都没标 → 沿用旧文本
    const nextHasNl = newNoNl ? false : oldNoNl ? true : prevHasNl;
    return out.join('\n') + (nextHasNl && out.length > 0 ? '\n' : '');
}

/** 把一条 path 写到克隆出来的值上（对象键 / 数组下标两种段） */
function setAt(root: unknown, path: readonly ChangeSegment[], value: unknown): unknown {
    if (path.length === 0) return value;
    const [head, ...rest] = path;
    if (Array.isArray(root)) {
        const copy = root.slice();
        copy[Number(head)] = setAt(root[Number(head)], rest, value);
        return copy;
    }
    const obj = isPlainObject(root) ? { ...root } : {};
    obj[String(head)] = setAt(obj[String(head)], rest, value);
    return obj;
}

/** 把一条 path 删掉（对象键删除；数组下标由调用方按降序处理） */
function deleteAt(root: unknown, path: readonly ChangeSegment[]): unknown {
    if (path.length === 0) return undefined;
    const [head, ...rest] = path;
    if (Array.isArray(root)) {
        const copy = root.slice();
        const i = Number(head);
        if (rest.length === 0) {
            copy.splice(i, 1);
            return copy;
        }
        copy[i] = deleteAt(copy[i], rest);
        return copy;
    }
    if (!isPlainObject(root)) return root;
    const obj = { ...root };
    const key = String(head);
    if (rest.length === 0) delete obj[key];
    else obj[key] = deleteAt(obj[key], rest);
    return obj;
}

/**
 * 把一组 changes 应用回值上（round-trip 测试 / 回放用；不改入参）。
 *
 * 顺序：先处理 delete（数组按下标降序，免得删前面的把后面的位移），再处理 set / udiff。
 */
export function applyUpdateChanges<T>(root: T, changes: readonly UpdateChange[]): T {
    let out: unknown = root;
    const isDelete = (c: UpdateChange): boolean => c.delete === true;
    const lastIndex = (c: UpdateChange): number => {
        const seg = c.path[c.path.length - 1];
        return typeof seg === 'number' ? seg : 0;
    };
    const deletes = changes.filter(isDelete).sort((a, b) => lastIndex(b) - lastIndex(a));
    const others = changes.filter((c) => !isDelete(c));
    for (const c of deletes) out = deleteAt(out, c.path);
    for (const c of others) {
        if (c.udiff !== undefined) {
            const cur = getAt(out, c.path);
            if (typeof cur !== 'string') continue;
            const next = applyUdiff(cur, c.udiff);
            if (next !== null) out = setAt(out, c.path, next);
        } else if (c.set !== undefined) {
            out = setAt(out, c.path, c.set);
        }
    }
    return out as T;
}

/** 按 path 取值（applyUpdateChanges 用） */
function getAt(root: unknown, path: readonly ChangeSegment[]): unknown {
    let cur: unknown = root;
    for (const seg of path) {
        if (cur === null || typeof cur !== 'object') return undefined;
        if (Array.isArray(cur)) cur = cur[Number(seg)];
        else cur = (cur as Record<string, unknown>)[String(seg)];
    }
    return cur;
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
