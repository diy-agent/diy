// 展示用 YAML：把一行的值渲染成「人能读的」YAML 文本（不承诺被解析回去）。
//
// 为什么不用库：① 浏览器包体积；② 我们要的是**读得顺**（字段按人关心的顺序、内嵌 JSON 解开、
// 时间戳成本地时间），库只会把对象原样倒出来 —— 那正是用户说的「嵌套 JSON 很难阅读」。
// 为什么不复用 `apps/diy-app/src/shared/yaml-lines.ts`：那份要的是**行模型 + 折叠 + 两侧 diff**（renderer 专用，
// 还带一份 diff 算法）；这里只要一段纯文本，且消费方是 React 包，不能反向依赖 app。

/** 简单到不用加引号的字符串？其余一律 JSON 转义（读起来无歧义，也不会被 YAML 语义曲解） */
function plainSafe(s: string): boolean {
    if (s === '') return false;
    // 本地时间戳（`2026-12-09T16:17:18+08:00`）不加引号更像时间、也不至于被当成数字
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/.test(s)) return true;
    if (/^[-+.\d]/.test(s)) return false; // 看起来像数字 / 布尔 / null
    if (/^(true|false|null|yes|no|on|off|y|n|~)$/i.test(s)) return false;
    if (/^\s|\s$/.test(s)) return false;
    if (s.includes(': ') || s.endsWith(':') || s.includes(' #')) return false;
    if (/[[\]{},"'|>&*!%@`?#\t]/.test(s)) return false;
    return true;
}

/** 标量 → 单行文本；null = 「不是行内能写完的」（多行文本 / 容器） */
function scalar(v: unknown): string | null {
    if (v === null || v === undefined) return 'null';
    if (typeof v === 'number') return Number.isFinite(v) ? String(v) : 'null';
    if (typeof v === 'boolean') return String(v);
    if (typeof v === 'string') {
        if (v === '') return '""';
        if (v.includes('\n')) return null;
        return plainSafe(v) ? v : JSON.stringify(v);
    }
    return null;
}

function isEmptyContainer(v: unknown): boolean {
    if (Array.isArray(v)) return v.length === 0;
    if (v !== null && typeof v === 'object') return Object.keys(v as object).length === 0;
    return false;
}

function entriesOf(v: unknown): [string, unknown][] {
    return Object.entries(v as Record<string, unknown>);
}

/** 多行文本 → 块标量 `|` 的正文行 */
function blockLines(out: string[], indent: number, text: string): void {
    for (const line of text.split('\n')) out.push(line === '' ? '' : `${'  '.repeat(indent)}${line}`);
}

/** 键值：`key: <标量>` / `key: |` + 块 / `key:` + 子结构 */
function emitKey(out: string[], indent: number, key: string, v: unknown): void {
    const pad = '  '.repeat(indent);
    const sc = scalar(v);
    if (sc !== null) {
        out.push(`${pad}${key}: ${sc}`);
        return;
    }
    if (isEmptyContainer(v)) {
        out.push(`${pad}${key}: ${Array.isArray(v) ? '[]' : '{}'}`);
        return;
    }
    if (typeof v === 'string') {
        out.push(`${pad}${key}: |`);
        blockLines(out, indent + 1, v);
        return;
    }
    if (Array.isArray(v)) {
        out.push(`${pad}${key}:`);
        emitArray(out, indent + 1, v);
        return;
    }
    out.push(`${pad}${key}:`);
    for (const [k, vv] of entriesOf(v)) emitKey(out, indent + 1, k, vv);
}

/** 数组项：`- <标量>`；对象项首键与 `-` 同行（少一层缩进，读起来像清单） */
function emitArray(out: string[], indent: number, arr: unknown[]): void {
    const pad = '  '.repeat(indent);
    for (const item of arr) {
        const sc = scalar(item);
        if (sc !== null) {
            out.push(`${pad}- ${sc}`);
            continue;
        }
        if (isEmptyContainer(item)) {
            out.push(`${pad}- ${Array.isArray(item) ? '[]' : '{}'}`);
            continue;
        }
        if (typeof item === 'string') {
            out.push(`${pad}- |`);
            blockLines(out, indent + 1, item);
            continue;
        }
        if (Array.isArray(item)) {
            out.push(`${pad}-`);
            emitArray(out, indent + 1, item);
            continue;
        }
        const entries = entriesOf(item);
        const [k0, v0] = entries[0] ?? ['', null];
        const sc0 = scalar(v0);
        if (sc0 !== null) {
            out.push(`${pad}- ${k0}: ${sc0}`);
        } else if (isEmptyContainer(v0)) {
            out.push(`${pad}- ${k0}: ${Array.isArray(v0) ? '[]' : '{}'}`);
        } else if (typeof v0 === 'string') {
            out.push(`${pad}- ${k0}: |`);
            blockLines(out, indent + 1, v0);
        } else if (Array.isArray(v0)) {
            out.push(`${pad}- ${k0}:`);
            emitArray(out, indent + 1, v0);
        } else {
            out.push(`${pad}- ${k0}:`);
            for (const [k, vv] of entriesOf(v0)) emitKey(out, indent + 1, k, vv);
        }
        for (const [k, vv] of entries.slice(1)) emitKey(out, indent + 1, k, vv);
    }
}

/** 任意 JSON 值 → YAML 文本 */
export function toYamlText(value: unknown): string {
    const out: string[] = [];
    const sc = scalar(value);
    if (sc !== null) return sc;
    if (isEmptyContainer(value)) return Array.isArray(value) ? '[]' : '{}';
    if (Array.isArray(value)) emitArray(out, 0, value);
    else if (typeof value === 'string') blockLines(out, 0, value);
    else for (const [k, vv] of entriesOf(value)) emitKey(out, 0, k, vv);
    return out.join('\n');
}

function pad2(n: number): string {
    return String(n).padStart(2, '0');
}

/** epoch ms → `2026-12-09T15:11:01+08:00`（本地时区，带偏移；裸数字看不出是哪天） */
export function isoLocal(ms: number): string {
    const d = new Date(ms);
    const off = -d.getTimezoneOffset();
    const sign = off >= 0 ? '+' : '-';
    const abs = Math.abs(off);
    return (
        `${String(d.getFullYear())}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}` +
        `T${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}` +
        `${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`
    );
}

/** 人打开「源码」先看什么：账本字段按关心程度排，内部 id / 时间垫底 */
const FIELD_ORDER = [
    'number',
    'status',
    'requirement',
    'plan',
    'todos',
    'review_notes',
    'owner',
    'kind',
    'seq',
    'id',
    'task_id',
    'source_message_id',
    'parent_id',
    'created_at',
    'updated_at',
    'title',
    'body',
    'accept',
];

/** 库里存成 JSON 字符串的列（`todos` / `review_notes`）—— 解开成真列表，人才不用眯着眼数引号 */
const JSON_COLUMNS = new Set(['todos', 'review_notes', 'checks']);

/**
 * `task_units` 的一行 → 可读 YAML。
 * 三件事：字段排序、内嵌 JSON 解开、时间戳成本地时间；**一条都不删**（NULL 与空串照留，源码视图的本分）。
 */
export function unitRowToYaml(row: Record<string, unknown>): string {
    const keys = Object.keys(row);
    const ordered = [...FIELD_ORDER.filter((k) => keys.includes(k)), ...keys.filter((k) => !FIELD_ORDER.includes(k))];
    const view: Record<string, unknown> = {};
    for (const key of ordered) {
        const v = row[key];
        view[key] = decodeCell(key, v);
    }
    return toYamlText(view);
}

/**
 * 工具输出 / 任意对象 → 展示用 YAML（`todos` 这类 JSON 列先解开）。
 *
 * 为什么不是 `JSON.stringify`：用户 2026-12-11 又提了一次「嵌套 JSON 很难阅读」——
 * 那次贴的正是 `unit_get` 的输出，`todos` 是 `"[{\"id\":\"c1\"…}]"` 一坨转义串。
 * 源码视图（`unitRowToYaml`）早就是 YAML 了，工具结果这块还落在 JSON 上，两边不一致。
 */
export function toYamlDisplay(value: unknown): string {
    const decode = (v: unknown): unknown => {
        if (Array.isArray(v)) return v.map(decode);
        if (v !== null && typeof v === 'object') {
            return Object.fromEntries(
                Object.entries(v as Record<string, unknown>).map(([key, item]) => [key, decodeCell(key, decode(item))]),
            );
        }
        return v;
    };
    return toYamlText(decode(value));
}

function decodeCell(key: string, v: unknown): unknown {
    if (typeof v === 'number' && key.endsWith('_at') && v > 1_000_000_000_000) return isoLocal(v);
    if (typeof v !== 'string' || !JSON_COLUMNS.has(key)) return v;
    const t = v.trim();
    if (!t.startsWith('[') && !t.startsWith('{')) return v;
    try {
        return JSON.parse(t) as unknown;
    } catch {
        return v; // 存的不是合法 JSON（历史脏数据）→ 原样给
    }
}
