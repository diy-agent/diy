// fenceRenderers.test.tsx —— 宿主只认「语言 → 渲染器」注册表（依赖倒置的口子）
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';

import { Markdown } from '../src/components/Markdown';
import { clearFenceRenderers, registerFenceRenderer } from '../src/extensions/fences';

afterEach(() => clearFenceRenderers());

describe('围栏渲染器注册表', () => {
    it('注册了语言就把代码块交给它，并带上 fallback', () => {
        registerFenceRenderer('demo', ({ code, fallback }) => (
            <div data-test="demo-renderer" data-fallback={String(Boolean(fallback))}>
                {code}
            </div>
        ));
        const html = renderToStaticMarkup(<Markdown text={'```demo\nhello\n```'} />);
        expect(html).toContain('data-test="demo-renderer"');
        expect(html).toContain('hello');
        expect(html).toContain('data-fallback="true"');
    });

    it('没注册的语言仍走默认代码块；坏的空注册被清掉后也一样', () => {
        const html = renderToStaticMarkup(<Markdown text={'```unknown\nline\n```'} />);
        expect(html).toContain('data-slot="code-block"');
        expect(html).toContain('unknown');
    });

    it('模型少换行把开启围栏粘在正文末尾时仍按 3 个围栏渲染（不把图弄丢）', () => {
        registerFenceRenderer('mermaid', ({ code }) => <div data-test="m-renderer">{code}</div>);
        const text = [
            '```mermaid',
            'flowchart TB',
            '  A --> B',
            '```',
            '',
            '批 1 等你验收。```mermaid',
            'sequenceDiagram',
            '  U->>B: hi',
            '```',
            '',
            '```mermaid',
            'flowchart LR',
            '  A --> B',
            '```',
        ].join('\n');
        const html = renderToStaticMarkup(<Markdown text={text} />);
        expect(html.match(/data-test="m-renderer"/g)?.length).toBe(3);
        expect(html).toContain('flowchart TB');
        expect(html).toContain('sequenceDiagram');
        expect(html).toContain('flowchart LR');
        // 「批 1 等你验收。」是正文，不能跟围栏代码混在一起
        expect(html).not.toContain('批 1 等你验收。sequenceDiagram');
    });

    it('围栏粘连时先修围栏再规范化地址：图内 `**url**` 不被剥成裸地址', () => {
        registerFenceRenderer('mermaid', ({ code }) => <div data-test="m-renderer">{code}</div>);
        const text = '批 1 等你验收。```mermaid\nflowchart LR\n  A["**https://example.com/x**"] --> B\n```';
        const html = renderToStaticMarkup(<Markdown text={text} />);
        expect(html).toContain('**https://example.com/x**');
    });
});
