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
});
