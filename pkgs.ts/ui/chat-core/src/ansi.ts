// ansi.ts —— 终端 ANSI 控制序列 → 可渲染的带样式文本段（u11）。
//
// 为什么要有：shell 工具的输出常带颜色 / 进度条控制符（`\u001b[31m` / `\u001b[39m` / `\r`），
// 原样扔进代码块就是乱码 + 一整行错乱。这里把它解析成「行 → 段（文本 + 样式）」交给 UI 画：
//   · SGR（`ESC[…m`）：前/背景色（30–37 / 90–97 / 38;5;n / 38;2;r;g;b）、粗体 / 暗 / 斜 / 下划线 /
//     反显 / 删除线，0 重置、各关断码；
//   · 光标控制：`\r` 回到行首（进度条覆盖写）、`\b` 回退一格、`\t` 到下一个 8 列制表位；
//   · `ESC[K`（擦到行尾 / 整行 / 行首）、其余 CSI / OSC / 字符集切换**剥掉**（不显示乱码）。
//
// 判据住这里（纯函数、无 React / 无 IO）：能单测；UI 只按样式表映射 class。

export type AnsiColor =
    | 'black'
    | 'red'
    | 'green'
    | 'yellow'
    | 'blue'
    | 'magenta'
    | 'cyan'
    | 'white'
    | 'bright-black'
    | 'bright-red'
    | 'bright-green'
    | 'bright-yellow'
    | 'bright-blue'
    | 'bright-magenta'
    | 'bright-cyan'
    | 'bright-white';

export interface AnsiStyle {
    fg?: AnsiColor;
    bg?: AnsiColor;
    bold?: boolean;
    dim?: boolean;
    italic?: boolean;
    underline?: boolean;
    inverse?: boolean;
    strike?: boolean;
}

export interface AnsiSpan {
    text: string;
    style: AnsiStyle;
}

/** 一行 = 若干 span（换行已切开；空行是空数组） */
export type AnsiLine = AnsiSpan[];

const BASIC: readonly AnsiColor[] = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white'];
const BRIGHT: readonly AnsiColor[] = [
    'bright-black',
    'bright-red',
    'bright-green',
    'bright-yellow',
    'bright-blue',
    'bright-magenta',
    'bright-cyan',
    'bright-white',
];

/** 16 色近似 RGB（xterm 调色板），用于把 256 色 / 真彩色映射回最近的 16 色之一 */
const PALETTE: readonly (readonly [AnsiColor, number, number, number])[] = [
    ['black', 0, 0, 0],
    ['red', 205, 0, 0],
    ['green', 0, 205, 0],
    ['yellow', 205, 205, 0],
    ['blue', 0, 0, 238],
    ['magenta', 205, 0, 205],
    ['cyan', 0, 205, 205],
    ['white', 229, 229, 229],
    ['bright-black', 127, 127, 127],
    ['bright-red', 255, 0, 0],
    ['bright-green', 0, 255, 0],
    ['bright-yellow', 255, 255, 0],
    ['bright-blue', 92, 92, 255],
    ['bright-magenta', 255, 0, 255],
    ['bright-cyan', 0, 255, 255],
    ['bright-white', 255, 255, 255],
];

function nearestColor(r: number, g: number, b: number): AnsiColor {
    let best: AnsiColor = 'white';
    let bestDist = Number.POSITIVE_INFINITY;
    for (const [name, pr, pg, pb] of PALETTE) {
        const d = (r - pr) ** 2 + (g - pg) ** 2 + (b - pb) ** 2;
        if (d < bestDist) {
            bestDist = d;
            best = name;
        }
    }
    return best;
}

function colorOf256(n: number): AnsiColor | undefined {
    if (!Number.isFinite(n) || n < 0 || n > 255) return undefined;
    if (n < 16) return [...BASIC, ...BRIGHT][n];
    if (n < 232) {
        const idx = n - 16;
        const steps = [0, 95, 135, 175, 215, 255];
        const r = steps[Math.floor(idx / 36) % 6]!;
        const g = steps[Math.floor(idx / 6) % 6]!;
        const b = steps[idx % 6]!;
        return nearestColor(r, g, b);
    }
    const v = 8 + 10 * (n - 232);
    return nearestColor(v, v, v);
}

/** 从参数表读一条扩展色（`5;n` 256 色 / `2;r;g;b` 真彩）；返回颜色与消费到的下标之后 */
function readExtended(parts: readonly number[], index: number): { color?: AnsiColor; next: number } {
    const mode = parts[index + 1];
    if (mode === 5) {
        const n = parts[index + 2];
        const color = n === undefined ? undefined : colorOf256(n);
        return { ...(color === undefined ? {} : { color }), next: index + 3 };
    }
    if (mode === 2) {
        const r = parts[index + 2];
        const g = parts[index + 3];
        const b = parts[index + 4];
        const color = r === undefined || g === undefined || b === undefined ? undefined : nearestColor(r, g, b);
        return { ...(color === undefined ? {} : { color }), next: index + 5 };
    }
    return { next: index + 2 };
}

/**
 * SGR 参数串 → 数字序列。
 *
 * 支持分号形式（`1;31`）与冒号子参数形式（`38:2::255:0:0` / `38:5:196`，ITU T.416）：
 * 冒号形式里 38/48 后的 color-space-id 位可能是空串，跳过它；其余带冒号的码只认首码。
 */
function sgrParts(params: string): number[] {
    if (params === '') return [0];
    const parts: number[] = [];
    for (const token of params.split(';')) {
        if (token === '') {
            parts.push(0);
            continue;
        }
        if (!token.includes(':')) {
            parts.push(Number(token));
            continue;
        }
        const subs = token.split(':');
        const head = Number(subs[0]);
        if (head !== 38 && head !== 48) {
            parts.push(head);
            continue;
        }
        parts.push(head);
        const mode = subs[1];
        if (mode === '5') {
            parts.push(5, subs[2] === undefined || subs[2] === '' ? 0 : Number(subs[2]));
        } else if (mode === '2') {
            // `38:2::r:g:b`（含 color-space-id 空位）或 `38:2:0:r:g:b` → 取最后三个当 r/g/b
            const rest = subs.slice(2).filter((sub) => sub !== '');
            const rgb = rest.slice(-3).map((sub) => Number(sub));
            parts.push(2, ...rgb);
        } else {
            parts.push(Number(mode ?? 0));
        }
    }
    return parts;
}

/** 应用一条 SGR 参数串（`ESC[` 与 `m` 之间那段）到当前样式 */
function applySgr(params: string, current: AnsiStyle): AnsiStyle {
    const parts = sgrParts(params);
    let style: AnsiStyle = { ...current };
    for (let i = 0; i < parts.length; i += 1) {
        const code = parts[i]!;
        if (!Number.isFinite(code)) continue;
        if (code === 0) {
            style = {};
        } else if (code === 1) {
            style.bold = true;
        } else if (code === 2) {
            style.dim = true;
        } else if (code === 3) {
            style.italic = true;
        } else if (code === 4) {
            style.underline = true;
        } else if (code === 7) {
            style.inverse = true;
        } else if (code === 9) {
            style.strike = true;
        } else if (code === 22) {
            delete style.bold;
            delete style.dim;
        } else if (code === 23) {
            delete style.italic;
        } else if (code === 24) {
            delete style.underline;
        } else if (code === 27) {
            delete style.inverse;
        } else if (code === 29) {
            delete style.strike;
        } else if (code >= 30 && code <= 37) {
            style.fg = BASIC[code - 30];
        } else if (code === 39) {
            delete style.fg;
        } else if (code >= 40 && code <= 47) {
            style.bg = BASIC[code - 40];
        } else if (code === 49) {
            delete style.bg;
        } else if (code >= 90 && code <= 97) {
            style.fg = BRIGHT[code - 90];
        } else if (code >= 100 && code <= 107) {
            style.bg = BRIGHT[code - 100];
        } else if (code === 38 || code === 48) {
            const ext = readExtended(parts, i);
            i = ext.next - 1;
            if (ext.color !== undefined) {
                if (code === 38) style.fg = ext.color;
                else style.bg = ext.color;
            }
        }
    }
    return style;
}

interface Cell {
    ch: string;
    style: AnsiStyle;
}

function sameStyle(a: AnsiStyle, b: AnsiStyle): boolean {
    return (
        a.fg === b.fg &&
        a.bg === b.bg &&
        a.bold === b.bold &&
        a.dim === b.dim &&
        a.italic === b.italic &&
        a.underline === b.underline &&
        a.inverse === b.inverse &&
        a.strike === b.strike
    );
}

function lineToSpans(cells: readonly (Cell | undefined)[]): AnsiSpan[] {
    const spans: AnsiSpan[] = [];
    for (let i = 0; i < cells.length; i += 1) {
        const cell = cells[i];
        // 光标跳过的位置 = 空格（缺格不吞掉视觉空白）
        const ch = cell === undefined ? ' ' : cell.ch;
        const style = cell === undefined ? {} : cell.style;
        const prev = spans[spans.length - 1];
        if (prev !== undefined && sameStyle(prev.style, style)) prev.text += ch;
        else spans.push({ text: ch, style });
    }
    return spans;
}

/**
 * 把带 ANSI 控制序列的文本解析成「行 → 段」。
 *
 * 空串 → `[]`；结尾的 `\n` 会多出一空行（与按行 split 的直觉一致，渲染时就是换行）。
 */
export function parseAnsi(input: string): AnsiLine[] {
    if (input === '') return [];
    const lines: Cell[][] = [];
    let line: Cell[] = [];
    let cursor = 0;
    let style: AnsiStyle = {};
    const put = (ch: string): void => {
        line[cursor] = { ch, style };
        cursor += 1;
    };
    let i = 0;
    while (i < input.length) {
        const codePoint = input.codePointAt(i)!;
        const ch = String.fromCodePoint(codePoint);
        i += ch.length;
        if (ch === '\u001b') {
            const next = input[i];
            if (next === '[') {
                // CSI：参数 0x30–0x3f、中间字节 0x20–0x2f、终止字节 0x40–0x7e
                let j = i + 1;
                let params = '';
                while (j < input.length) {
                    const code = input.charCodeAt(j);
                    if (code >= 0x30 && code <= 0x3f) {
                        params += input[j];
                        j += 1;
                    } else if (code >= 0x20 && code <= 0x2f) {
                        j += 1;
                    } else break;
                }
                const final = input[j];
                if (final !== undefined && input.charCodeAt(j) >= 0x40 && input.charCodeAt(j) <= 0x7e) {
                    if (final === 'm') {
                        style = applySgr(params, style);
                    } else if (final === 'K') {
                        const mode = params === '' ? 0 : Number(params.split(';')[0] ?? '0');
                        if (mode === 2) {
                            line = [];
                            cursor = 0;
                        } else if (mode === 0) {
                            line.length = Math.min(line.length, cursor);
                        } else if (mode === 1) {
                            for (let k = 0; k < cursor; k += 1) line[k] = { ch: ' ', style };
                        }
                    }
                    i = j + 1;
                } else {
                    i = j;
                }
                continue;
            }
            if (next === ']') {
                // OSC：`ESC]…BEL` 或 `ESC]…ESC\`
                let j = i + 1;
                while (j < input.length) {
                    if (input[j] === '\u0007') {
                        j += 1;
                        break;
                    }
                    if (input[j] === '\u001b' && input[j + 1] === '\\') {
                        j += 2;
                        break;
                    }
                    j += 1;
                }
                i = j;
                continue;
            }
            if (next === '(' || next === ')' || next === '*' || next === '+' || next === '-' || next === '.' || next === '/') {
                // 字符集切换：ESC ( B 之类
                i += 2;
                continue;
            }
            // 其余两字节转义（ESC 7 / ESC M / ESC = …）
            i += 1;
            continue;
        }
        if (ch === '\n') {
            lines.push(line);
            line = [];
            cursor = 0;
        } else if (ch === '\r') {
            cursor = 0;
        } else if (ch === '\b') {
            cursor = Math.max(0, cursor - 1);
        } else if (ch === '\t') {
            const stop = (Math.floor(cursor / 8) + 1) * 8;
            while (cursor < stop) put(' ');
        } else {
            const code = ch.codePointAt(0)!;
            if (code < 0x20 || code === 0x7f) continue; // 其他控制符剥掉
            put(ch);
        }
    }
    lines.push(line);
    return lines.map(lineToSpans);
}

/** 把解析后的行拼回纯文本（供需要纯文本的地方：复制 / 字数统计） */
export function ansiPlainText(lines: readonly AnsiLine[]): string {
    return lines.map((spans) => spans.map((span) => span.text).join('')).join('\n');
}
