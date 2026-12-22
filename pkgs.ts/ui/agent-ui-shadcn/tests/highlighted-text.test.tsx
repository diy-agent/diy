// highlighted-text.test.tsx —— 搜索词高亮（u87）：命中区间渲染成 <mark>。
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

    it('无区间 / 空文本原样输出', () => {
        expect(renderToStaticMarkup(<HighlightedText text="diy-spike" ranges={[]} />)).toBe(
            'diy-spike',
        );
        expect(renderToStaticMarkup(<HighlightedText text="" ranges={[[0, 2]]} />)).toBe('');
    });
});
