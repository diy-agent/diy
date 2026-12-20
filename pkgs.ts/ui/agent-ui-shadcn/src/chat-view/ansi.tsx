// ansi.tsx —— 把 shell 工具输出里的 ANSI 控制序列画成带样式的文本（u11）。
//
// 解析归 `@diy-agent/chat-core` 的 `parseAnsi`（纯函数、可单测）；这里只做「样式 → Tailwind
// class」的映射：颜色用 Tailwind 调色板色（终端色板本身是固定的 16 色，不是品牌色），
// 粗体用 `font-semibold`（docs/standards/design.md §2 禁 font-bold），反显无颜色时走语义变量。

import { useMemo, type ReactNode } from 'react';

import { parseAnsi, type AnsiColor, type AnsiStyle } from '@diy-agent/chat-core';

const FG: Record<AnsiColor, string> = {
    black: 'text-neutral-500',
    red: 'text-red-500',
    green: 'text-green-500',
    yellow: 'text-yellow-500',
    blue: 'text-blue-500',
    magenta: 'text-fuchsia-500',
    cyan: 'text-cyan-500',
    white: 'text-foreground',
    'bright-black': 'text-muted-foreground',
    'bright-red': 'text-red-400',
    'bright-green': 'text-green-400',
    'bright-yellow': 'text-yellow-400',
    'bright-blue': 'text-blue-400',
    'bright-magenta': 'text-fuchsia-400',
    'bright-cyan': 'text-cyan-400',
    'bright-white': 'text-foreground',
};

const BG: Record<AnsiColor, string> = {
    black: 'bg-neutral-500/25',
    red: 'bg-red-500/25',
    green: 'bg-green-500/25',
    yellow: 'bg-yellow-500/25',
    blue: 'bg-blue-500/25',
    magenta: 'bg-fuchsia-500/25',
    cyan: 'bg-cyan-500/25',
    white: 'bg-foreground/20',
    'bright-black': 'bg-muted-foreground/25',
    'bright-red': 'bg-red-400/30',
    'bright-green': 'bg-green-400/30',
    'bright-yellow': 'bg-yellow-400/30',
    'bright-blue': 'bg-blue-400/30',
    'bright-magenta': 'bg-fuchsia-400/30',
    'bright-cyan': 'bg-cyan-400/30',
    'bright-white': 'bg-foreground/30',
};

/** 一条 span 的样式 → class（空串 = 默认，不用包 span） */
export function ansiStyleClass(style: AnsiStyle): string {
    const classes: string[] = [];
    let fg = style.fg;
    let bg = style.bg;
    if (style.inverse === true) {
        // 近似：终端反显是「实底 + 反色字」；这里走同一套调色板 class（半透明底），
        // 只给了前景色加反显时得到 `bg-red-500/25` 而不是实底 —— 视觉近似，暂接受（复审结论）
        const swapped = fg;
        fg = bg;
        bg = swapped;
        if (fg === undefined && bg === undefined) classes.push('bg-foreground text-background');
    }
    if (fg !== undefined) classes.push(FG[fg]);
    if (bg !== undefined) classes.push(BG[bg]);
    if (style.bold === true) classes.push('font-semibold');
    if (style.dim === true) classes.push('opacity-60');
    if (style.italic === true) classes.push('italic');
    if (style.underline === true) classes.push('underline underline-offset-2');
    if (style.strike === true) classes.push('line-through');
    return classes.join(' ');
}

/** 带 ANSI 样式的文本（放在 `<code>` / `<pre>` 里用；换行保留） */
export function AnsiText({ text }: { text: string }): ReactNode {
    // 只在展开 / 挂载时才走到这里（折叠态不解析，u21）；同一份 text 不重复解析
    const lines = useMemo(() => parseAnsi(text), [text]);
    const nodes: ReactNode[] = [];
    for (let li = 0; li < lines.length; li += 1) {
        if (li > 0) nodes.push('\n');
        const spans = lines[li]!;
        for (let si = 0; si < spans.length; si += 1) {
            const span = spans[si]!;
            const cls = ansiStyleClass(span.style);
            nodes.push(
                cls === '' ? (
                    span.text
                ) : (
                    <span key={`${String(li)}-${String(si)}`} className={cls}>
                        {span.text}
                    </span>
                ),
            );
        }
    }
    return <>{nodes}</>;
}
