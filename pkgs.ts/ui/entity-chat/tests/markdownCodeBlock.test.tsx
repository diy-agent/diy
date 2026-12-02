// markdownCodeBlock.test.tsx —— 代码块必须画成「块」，而不是一段不换行的正文（## 60）
//
// 病根：react-markdown v9 起 `code` 组件不再有 `inline` 参数、`className` 只带语言，
// 「无语言围栏」和「行内 code」在 code 组件眼里长得一样；早先按 language===undefined 判行内，
// 结果是整块代码被当行内渲染 —— 换行被折叠、字体不等宽（用户 2026-12-02 报的「不换行段落」）。
// 现在判据是结构性的（<pre> 用 context 声明「我在块级」），渲染落到 ui-shadcn 的 CodeBlock 组件族
// （与 shadcn 官方 AI 范例 examples/base/code-block-markdown.tsx 同一套结构），这里把它钉住。
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

const room = { id: 'task-1', type: 'task', name: '任务', data: {} };

vi.mock('../src/store', async () => {
    const actual = await vi.importActual<Record<string, unknown>>('../src/store');
    return {
        ...actual,
        useSelectedRoom: () => room,
        diy2: {
            units: { get: () => Promise.resolve({ need: { title: 'x', number: 1, status: 'open', accept: '' } }) },
        },
    };
});

const { Markdown } = await import('../src/components/Markdown');

const render = (text: string): string => renderToStaticMarkup(<Markdown text={text} />);

/** 数出代码块里有几行（CodeBlockLine 每行一个） */
const lineCount = (html: string): number => html.split('data-slot="code-block-line"').length - 1;

describe('代码块', () => {
    it('没写语言的围栏也是代码块（CodeBlock + <pre>），不能退化成行内 code', () => {
        const html = render('```\nline1\nline2\n```');
        expect(html).toContain('data-slot="code-block"');
        expect(html).toContain('data-slot="code-block-content"');
        expect(html).toContain('<pre');
        // 两行源码 = 两行 CodeBlockLine，换行交给 <pre> 呈现，而不是被折叠成一段
        expect(lineCount(html)).toBe(2);
        expect(html).toContain('line1');
        expect(html).toContain('line2');
        // 没写语言：标题显示 text，且不猜高亮
        expect(html).toContain('>text<');
        expect(html).not.toContain('<span style=');
    });

    it('写了语言的围栏：标题是语言名', () => {
        const html = render('```ts\nconst a = 1;\n```');
        expect(html).toContain('data-slot="code-block"');
        expect(html).toContain('>ts<');
        expect(html).toContain('const a = 1;');
        expect(lineCount(html)).toBe(1);
    });

    it('行内 code 保持行内（不是 CodeBlock，浅底 + 等宽）', () => {
        const html = render('这是 `inline` 代码');
        expect(html).not.toContain('data-slot="code-block"');
        expect(html).toContain('<code');
        expect(html).toContain('rounded-sm bg-muted');
    });

    it('行内 code 与无语言代码块同段共存时各走各的', () => {
        const html = render('先说 `inline`：\n\n```\na\nb\n```');
        expect(html).toContain('rounded-sm bg-muted');
        expect(html).toContain('data-slot="code-block"');
        expect(lineCount(html)).toBe(2);
    });
});
