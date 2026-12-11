// raw-yaml.ts —— 把**原始请求体**（JSON 文本）排成 YAML 形状给人读（u49）。
//
// 用户 2026-12-10：「需要格式化为 yaml 形式多行显示，现在是单行；还需要把内部 yaml
// 字符也接续为整个 yaml 子节点，方便阅读」。
//
// 两件事：
//   1. 一条 66KB 的 JSON 挤在一行、只能横向滚 —— 按 YAML 的分层展开就是竖着读。
//      键的顺序按**人关心的次序**（model / messages / tools …），不是对象原序。
//   2. 消息的 `content` 往往是**一段 YAML 文本**（system 上下文 = diy 的信封）。
//      原样嵌进去会被转义成 `"你是「diy」…\nhelp:\n  about: |-…"` 一整行；
//      这里把它按行落下、缩进成子节点，`help:` / `about:` 就能像 YAML 一样顺着读下去。
//
// 边界：这是**给人读的**（与 `lib/yaml.ts` 同一个口径：不承诺被解析回去）。
// 要逐字节对账看「原文（JSON）」那个视图 —— 本模块不改原件、也不参与对账判定。

/** 简单到不用加引号的字符串？其余一律 JSON 转义（读起来无歧义） */
function plainSafe(s: string): boolean {
    if (s === '') return false;
    if (/^[-+.\d]/.test(s)) return false; // 看起来像数字
    if (/^(true|false|null|yes|no|on|off|y|n|~)$/i.test(s)) return false;
    if (/^\s|\s$/.test(s)) return false;
    if (s.includes(': ') || s.endsWith(':')) return false;
    if (/[[\]{},"'|>&*!%@`?#\t]/.test(s)) return false;
    return true;
}

function scalarText(value: unknown): string | undefined {
    if (value === null || value === undefined) return 'null';
    if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'null';
    if (typeof value === 'boolean') return String(value);
    if (typeof value === 'string') {
        // 多行文本不进标量分支：交给 `emitString` 按行落下（这正是「内部 YAML 接成子节点」）
        if (value.includes('\n')) return undefined;
        return plainSafe(value) ? value : JSON.stringify(value);
    }
    return undefined;
}

/** 去掉多行文本的公共缩进（原件里的 YAML 本就带缩进，再整体缩一层会越缩越深） */
function dedent(text: string): string[] {
    const lines = text.split('\n');
    const indents = lines.filter((line) => line.trim() !== '').map((line) => /^\s*/.exec(line)?.[0].length ?? 0);
    const common = indents.length === 0 ? 0 : Math.min(...indents);
    return lines.map((line) => (line.trim() === '' ? '' : line.slice(common)));
}

const KEY_ORDER = ['model', 'max_tokens', 'temperature', 'top_p', 'stream', 'stop', 'messages', 'tools'];

function orderedKeys(value: Record<string, unknown>): string[] {
    const keys = Object.keys(value);
    const known = KEY_ORDER.filter((key) => keys.includes(key));
    const rest = keys.filter((key) => !KEY_ORDER.includes(key));
    return [...known, ...rest];
}

const PAD = '  ';

/** 一段字符串值：多行就按行落下当子节点（内部 YAML 因此「接上」成真正的层级） */
function emitString(out: string[], indent: number, text: string): void {
    for (const line of dedent(text)) out.push(line === '' ? '' : `${PAD.repeat(indent)}${line}`);
}

function emitValue(out: string[], indent: number, value: unknown): void {
    const scalar = scalarText(value);
    if (scalar !== undefined) {
        out.push(`${PAD.repeat(indent)}${scalar}`);
        return;
    }
    if (typeof value === 'string') {
        // 多行文本：行已经由调用方写成了 `key:`，这里落正文
        emitString(out, indent, value);
        return;
    }
    if (Array.isArray(value)) {
        emitArray(out, indent, value);
        return;
    }
    emitObject(out, indent, value as Record<string, unknown>);
}

function emitField(out: string[], indent: number, key: string, value: unknown): void {
    const pad = PAD.repeat(indent);
    const scalar = scalarText(value);
    if (scalar !== undefined) {
        out.push(`${pad}${key}: ${scalar}`);
        return;
    }
    out.push(`${pad}${key}:`);
    emitValue(out, indent + 1, value);
}

function emitObject(out: string[], indent: number, value: Record<string, unknown>): void {
    for (const key of orderedKeys(value)) emitField(out, indent, key, value[key]);
}

function emitArray(out: string[], indent: number, value: unknown[]): void {
    const pad = PAD.repeat(indent);
    for (const item of value) {
        if (item !== null && typeof item === 'object' && !Array.isArray(item)) {
            const record = item as Record<string, unknown>;
            const keys = orderedKeys(record);
            if (keys.length === 0) {
                out.push(`${pad}- {}`);
                continue;
            }
            // 第一行贴着 `- ` 起，后面的键与它对齐（YAML 惯用形状）
            const first = scalarText(record[keys[0]!]);
            if (first !== undefined) {
                out.push(`${pad}- ${keys[0]}: ${first}`);
            } else {
                out.push(`${pad}- ${keys[0]}:`);
                emitValue(out, indent + 2, record[keys[0]!]);
            }
            for (const key of keys.slice(1)) emitField(out, indent + 1, key, record[key]);
            continue;
        }
        const scalar = scalarText(item);
        if (scalar !== undefined) {
            out.push(`${pad}- ${scalar}`);
            continue;
        }
        out.push(`${pad}-`);
        emitValue(out, indent + 1, item);
    }
}

/**
 * 任意值 → YAML 形状的多行文本（概览页签用：属性表原来是一条条单行 JSON 串）。
 *
 * 与 `yamlOfRawBody` 共用同一套排版：多行字符串按行落下、内层 YAML 因此接成子节点；
 * 单行标量照旧 `key: value`。键序保持原样（属性表没有「model / messages」那种人熟悉
 * 的固定次序，按 span 写出来的顺序读最省事）。
 */
export function yamlOfValue(value: unknown): string {
    const out: string[] = [];
    if (Array.isArray(value)) emitArray(out, 0, value);
    else if (value !== null && typeof value === 'object') emitObject(out, 0, value as Record<string, unknown>);
    else if (typeof value === 'string') {
        if (!value.includes('\n')) out.push(value);
        else emitString(out, 0, value);
    } else out.push(scalarText(value) ?? String(value));
    return out.join('\n');
}

/**
 * 原始请求体 → YAML 形状的多行文本。
 *
 * 解不出 JSON（网关包了层 HTML / 半截包）时**原样返回** —— 反而要看它长什么样，
 * 这时候格式化等于把证据洗掉。
 */
export function yamlOfRawBody(body: string): string {
    let parsed: unknown;
    try {
        parsed = JSON.parse(body);
    } catch {
        return body;
    }
    if (parsed === null || typeof parsed !== 'object') return body;
    const out: string[] = [];
    if (Array.isArray(parsed)) emitArray(out, 0, parsed);
    else emitObject(out, 0, parsed as Record<string, unknown>);
    return out.join('\n');
}
