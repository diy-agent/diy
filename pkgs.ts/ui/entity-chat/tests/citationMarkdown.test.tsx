// 引用记号的渲染链路：Markdown → remark 插件 → components.a → CiteChip（2026-12-10）
//
// 只做**服务端渲染**断言（renderToStaticMarkup）：这条链路的重点是「文本被换成了
// chip 结构」，悬停交互由 InlineCitation 组件自身保证（shadcn 官方形态，不再测）。
// 用户消息不走 markdown（BubbleContent 是纯文本），所以这里直接测 Markdown 组件。

import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { Markdown } from '../src/components/Markdown';

function html(text: string): string {
    return renderToStaticMarkup(<Markdown text={text} />);
}

describe('Markdown 里的引用记号', () => {
    it('`#23` / `PR #787` / 仓库路径都变成 inline citation chip', () => {
        const out = html('看 #23 和 PR #787，见 docs/plans/2026-12-10-x.md');
        const chips = out.match(/data-slot="inline-citation-card-trigger"/g) ?? [];
        expect(chips).toHaveLength(3);
        expect(out).toContain('#23');
        expect(out).toContain('PR #787');
        expect(out).toContain('docs/plans/2026-12-10-x.md');
    });

    it('`#B2` 批号 / `#W3` WorkItem号也是 chip，`#2` 仍是 GitHub', () => {
        const out = html('看 #B2、#W3 和 #2');
        const chips = out.match(/data-slot="inline-citation-card-trigger"/g) ?? [];
        expect(chips).toHaveLength(3);
        expect(out).toContain('#B2');
        expect(out).toContain('#W3');
        expect(out).toContain('#2');
    });

    it('行内代码里的记号不动（不把代码画成引用）', () => {
        const out = html('跑 `#23` 这条命令');
        expect(out).toContain('<code');
        expect(out).not.toContain('inline-citation');
    });

    it('代码块里的 `PR #1` 也不动', () => {
        const out = html('```\nPR #1\n```');
        expect(out).not.toContain('inline-citation');
    });

    it('普通 markdown 链接照旧（不被引用分支吃掉）', () => {
        const out = html('[文档](https://example.com/x)');
        expect(out).toContain('href="https://example.com/x"');
        expect(out).not.toContain('inline-citation');
    });
});
