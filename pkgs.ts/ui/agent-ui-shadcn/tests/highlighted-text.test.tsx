// highlighted-text.test.tsx —— 搜索词高亮（u87）：命中区间渲染成 <mark>。
//
// 2027-01-01（Work #312 u6）：内容改成非受管的 innerHTML（一个固定 span 包住），
// 所以无区间时也输出一个 `<span class="contents">…</span>`（不再是裸文本节点）。
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { HighlightedText } from '../src/chat-view/composer';

describe('HighlightedText', () => {
    it('把命中区间包成 <mark>、其余原样', () => {
        const html = renderToStaticMarkup(
            <HighlightedText
                text="diy-spike"
                ranges={[
                    [0, 2],
                    [4, 8],
                ]}
            />,
        );
        expect(html.match(/<mark[^>]*>diy<\/mark>/)).not.toBeNull();
        expect(html.match(/<mark[^>]*>spike<\/mark>/)).not.toBeNull();
        expect(html).toContain('-');
    });

    it('无区间 / 空文本原样输出（仍包在固定的 span 里）', () => {
        const plain = renderToStaticMarkup(<HighlightedText text="diy-spike" ranges={[]} />);
        expect(plain).toContain('diy-spike');
        expect(plain).toContain('<span');
        expect(plain).not.toContain('<mark');
        expect(renderToStaticMarkup(<HighlightedText text="" ranges={[[0, 2]]} />)).not.toContain('<mark');
    });

    it('HTML 特殊字符会转义（非受管 innerHTML 不能把文本当标签）', () => {
        const html = renderToStaticMarkup(<HighlightedText text={'<img src=x> & "x"'} ranges={[]} />);
        expect(html).toContain('&lt;img src=x&gt;');
        expect(html).not.toContain('<img');
    });
});
