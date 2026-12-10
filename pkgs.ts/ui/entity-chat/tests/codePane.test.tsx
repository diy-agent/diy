// codePane.test.tsx —— 「编辑器质感」的两个组件（u44 / u46）。
//
// 仓库里的 .tsx 测试一律用 `renderToStaticMarkup`（没有 @testing-library/react，
// 见 `tests/turnFooterFailure.test.tsx`）——所以这里只钉「渲染出什么」，
// 交互（折叠、展开空隙）由纯函数测试 `codeLines.test.ts` / `codeDiff.test.ts` 覆盖。
//
// 判据：
//   P1 正文按行渲染：有行号、YAML 的键单独着色（不再是整块 `<pre>`）
//   P2 有父行可折叠的标（折叠后的隐藏规则见 codeLines.test）
//   P3 并排 diff：删的行在左（destructive 底色）、增的行在右（primary 底色）
//   P4 未改动的空隙折成「N 行未变」

import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { CodePane, SideBySideDiff } from '../src/components/CodePane';

const YAML = ['help:', '  about: |-', '    一行说明', 'vars:', '  task:', '    body: "空"'].join('\n');

describe('P1/P2 CodePane', () => {
    it('按行渲染并带行号；键单独着色', () => {
        const html = renderToStaticMarkup(<CodePane text={YAML} empty="" />);
        expect(html).toContain('help:');
        expect(html).toContain('一行说明');
        expect(html).toContain('text-primary'); // 键的配色
        expect(html).toMatch(/>\s*1\s*</); // 行号
    });

    it('有子级的行带折叠标', () => {
        const html = renderToStaticMarkup(<CodePane text={YAML} empty="" />);
        expect(html).toContain('折叠');
    });

    it('复制保真：缩进是真空格，行号与折叠标不进文本流（u44 修正）', () => {
        // 曾经的坑：缩进靠 `padding-left` 补 —— 一复制就全丢（粘出来 `help:` 与 `about:` 平级），
        // 而这一屏的用途恰恰是「拷出去对照」。现在缩进是原行里的真空格。
        const html = renderToStaticMarkup(<CodePane text={YAML} empty="" />);
        // 键与值分成两个 span 上色，所以断言各自那段（拼起来仍是原文）
        expect(html).toContain('>  about:<');
        expect(html).toContain(' |-<');
        expect(html).toContain('    一行说明'); // 缩进的正文行，前导空格原样
        expect(html).not.toContain('padding-left'); // 不再靠 CSS 补缩进
        expect(html).toContain('select-none'); // 行号 / 折叠标不进选区
    });

    it('空文本 => 显示 empty 那句话（不装作有内容）', () => {
        const html = renderToStaticMarkup(<CodePane text="" empty="（没有正文）" />);
        expect(html).toContain('（没有正文）');
    });
});

describe('P3/P4 并排 diff', () => {
    const before = ['a: 1', 'b: 2', 'c: 3'].join('\n');
    const after = ['a: 1', 'b: 20', 'c: 3'].join('\n');

    it('删的行在左、增的行在右，各自带底色', () => {
        const html = renderToStaticMarkup(<SideBySideDiff before={before} after={after} />);
        expect(html).toContain('b: 2');
        expect(html).toContain('b: 20');
        expect(html).toContain('bg-destructive/10');
        expect(html).toContain('bg-primary/10');
    });

    it('相隔远的改动：中间折成「N 行未变」', () => {
        const longBefore = Array.from({ length: 20 }, (_, i) => `l${String(i)}`).join('\n');
        const longAfter = longBefore
            .split('\n')
            .map((line, i) => (i === 1 || i === 18 ? `${line}!` : line))
            .join('\n');
        const html = renderToStaticMarkup(<SideBySideDiff before={longBefore} after={longAfter} />);
        expect(html).toContain('行未变');
        expect(html).not.toContain('l9');
    });

    it('两侧相同 ⇒ 明说「逐行相同」，不摊一大坨', () => {
        const html = renderToStaticMarkup(<SideBySideDiff before={before} after={before} />);
        expect(html).toContain('逐行相同');
    });
});
