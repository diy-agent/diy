// markdownCodeBlock.test.tsx —— 代码块必须画成「块」，而不是一段不换行的正文（## 60）
//
// 病根：react-markdown v9 起 `code` 组件不再有 `inline` 参数、`className` 只带语言，
// 「无语言围栏」和「行内 code」在 code 组件眼里长得一样；早先按 language===undefined 判行内，
// 结果是整块代码被当行内渲染 —— 换行被折叠、字体不等宽（用户 2026-12-02 报的「不换行段落」）。
// 现在判据是结构性的（<pre> 用 context 声明「我在块级」），这里把它钉住。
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

describe('代码块', () => {
    it('没写语言的围栏也是代码块（<pre>），不能退化成行内 code', () => {
        const html = render('```\nline1\nline2\n```');
        expect(html).toContain('<pre');
        // 换行必须留在同一段文本里，交给 <pre> 呈现，而不是被折叠
        expect(html).toContain('line1\nline2');
        expect(html).toContain('font-mono');
    });

    it('写了语言的围栏仍然是高亮代码块', () => {
        const html = render('```ts\nconst a = 1;\n```');
        expect(html).toContain('<pre');
        expect(html).toContain('hljs-keyword');
        expect(html).toContain('ts');
    });

    it('行内 code 保持行内（没有 <pre>，浅底色 + 等宽）', () => {
        const html = render('这是 `inline` 代码');
        expect(html).not.toContain('<pre');
        expect(html).toContain('<code');
        expect(html).toContain('bg-muted/70');
    });

    it('行内 code 与无语言代码块同段共存时各走各的', () => {
        const html = render('先说 `inline`：\n\n```\na\nb\n```');
        expect(html).toContain('bg-muted/70');
        expect(html).toContain('<pre');
        // 无语言块不猜高亮（不出现 hljs-xxx 彩色 span），源码原样落在 <code> 里
        expect(html).toMatch(/<pre[^>]*><code class="hljs bg-transparent p-0">a\nb<\/code><\/pre>/);
    });
});
