// ansi.test.ts —— ANSI 控制序列解析（u11）：颜色 / 样式 / 控制符剥除 / 进度条 \r 覆盖。

import { describe, expect, it } from 'vitest';

import { ansiPlainText, parseAnsi } from '../src/ansi';

describe('parseAnsi', () => {
    it('纯文本：一行一段，样式为空', () => {
        const lines = parseAnsi('hello');
        expect(lines).toHaveLength(1);
        expect(lines[0]).toEqual([{ text: 'hello', style: {} }]);
    });

    it('SGR 颜色 + 粗体 + 重置（\\u001b[31m…\\u001b[0m）', () => {
        const lines = parseAnsi('\u001b[31m红\u001b[0m 正常');
        expect(ansiPlainText(lines)).toBe('红 正常');
        expect(lines[0]).toEqual([
            { text: '红', style: { fg: 'red' } },
            { text: ' 正常', style: {} },
        ]);
    });

    it('\\u001b[39m 只重置前景色（不清粗体）；22/23/24/27/29 关对应样式', () => {
        const lines = parseAnsi('\u001b[1;31m粗红\u001b[39m还粗\u001b[22m不粗');
        expect(lines[0]).toEqual([
            { text: '粗红', style: { bold: true, fg: 'red' } },
            { text: '还粗', style: { bold: true } },
            { text: '不粗', style: {} },
        ]);
    });

    it('亮色（90–97）与 256 色 / 真彩色映射到最近色', () => {
        expect(parseAnsi('\u001b[92m')[0]).toEqual([]);
        expect(parseAnsi('\u001b[92m绿')[0]?.[0]?.style.fg).toBe('bright-green');
        // 38;5;196 ≈ 红（xterm 256 色 196 是 (255,0,0) → bright-red）
        expect(parseAnsi('\u001b[38;5;196mX')[0]?.[0]?.style.fg).toBe('bright-red');
        // 38;2;0;205;0 真彩 ≈ green
        expect(parseAnsi('\u001b[38;2;0;205;0mX')[0]?.[0]?.style.fg).toBe('green');
        // 49 清背景
        const bg = parseAnsi('\u001b[41m红底\u001b[49m无底')[0];
        expect(bg?.[0]?.style.bg).toBe('red');
        expect(bg?.[1]?.style.bg).toBeUndefined();
    });

    it('冒号子参数（ITU T.416）：38:5:n / 38:2::r:g:b / 48:5:n 同样识别', () => {
        expect(parseAnsi('\u001b[38:5:196mX')[0]?.[0]?.style.fg).toBe('bright-red');
        // 空 color-space-id 位（`::`）跳过，取最后三个当 r/g/b
        expect(parseAnsi('\u001b[38:2::0:205:0mX')[0]?.[0]?.style.fg).toBe('green');
        // color-space-id 写成 0 也不影响
        expect(parseAnsi('\u001b[38:2:0:0:0:238mX')[0]?.[0]?.style.fg).toBe('blue');
        expect(parseAnsi('\u001b[48:5:196mX')[0]?.[0]?.style.bg).toBe('bright-red');
    });

    it('光标控制符被剥掉，不会出现在文本里（CSI 非 m / OSC）', () => {
        const lines = parseAnsi('\u001b[2J\u001b[1;1H行首\u001b]0;窗口标题\u0007尾巴');
        expect(ansiPlainText(lines)).toBe('行首尾巴');
        expect(lines[0]?.every((span) => !span.text.includes('\u001b'))).toBe(true);
    });

    it('\\r 回行首覆盖写（进度条）；\\b 回退一格；\\t 到下一个 8 列', () => {
        expect(ansiPlainText(parseAnsi('10%\r20%'))).toBe('20%');
        // 后写的短，覆盖前面两字符，剩余尾巴保留
        expect(ansiPlainText(parseAnsi('abcdef\rXY'))).toBe('XYcdef');
        expect(ansiPlainText(parseAnsi('ab\bX'))).toBe('aX');
        expect(ansiPlainText(parseAnsi('a\tb'))).toBe('a       b');
    });

    it('ESC[K 擦除：0 擦到行尾 / 2 整行', () => {
        expect(ansiPlainText(parseAnsi('abcdef\u001b[3G\u001b[K'))).toBe('abcdef');
        expect(ansiPlainText(parseAnsi('abcde\rZ\u001b[K'))).toBe('Z');
        expect(ansiPlainText(parseAnsi('abc\u001b[2K新'))).toBe('新');
    });

    it('多行：换行切开每行，结尾换行多出空行', () => {
        const lines = parseAnsi('a\nb\n');
        expect(lines.map((spans) => spans.map((span) => span.text).join(''))).toEqual(['a', 'b', '']);
        expect(parseAnsi('')).toEqual([]);
        // 颜色跨行保持
        const colored = parseAnsi('\u001b[32ma\nb');
        expect(colored[0]?.[0]?.style.fg).toBe('green');
        expect(colored[1]?.[0]?.style.fg).toBe('green');
    });

    it('其他控制字符被剥掉（BEL / 其他 C0），tab 已展开', () => {
        expect(ansiPlainText(parseAnsi('a\u0007b\u0000c'))).toBe('abc');
    });
});
