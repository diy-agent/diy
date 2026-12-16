// ScopeBadge —— 条目上那颗可见性图标（2026-11-30）。
//
// 它存在的意义：以前「这条模型看不看得见」是隐含的（notice 一律不进上下文、error 一律只给人），
// 只有读代码才知道，于是配错了也看不出来。这个测试锁两件事：
//   1. 四阶各自有**能分辨**的符号与文案（不是四个一样的点）；
//   2. 定向名单要出现在提示里 —— 「谁收到」正是用来判断配没配错的那一半信息。

import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { ScopeBadge } from '../src/components/ScopeBadge';

const markup = (scope: 'trace' | 'self' | 'public' | 'ui', members: string[] = []) =>
    renderToStaticMarkup(<ScopeBadge visibility={{ scope, recipients: members }} />);

describe('ScopeBadge', () => {
    it('四阶的符号互不相同，并且带 data-scope 供样式 / 测试定位', () => {
        const glyphs = (['trace', 'self', 'public', 'ui'] as const).map((scope) => {
            const html = markup(scope);
            expect(html).toContain(`data-scope="${scope}"`);
            return html.replace(/<[^>]+>/g, '');
        });
        expect(new Set(glyphs).size).toBe(4);
    });

    it('每阶的提示说清「谁读得到」，ui 要明确点出任何模型都读不到', () => {
        expect(markup('ui')).toContain('只有人');
        expect(markup('ui')).toContain('任何模型都读不到');
        expect(markup('public')).toContain('全员可见');
        expect(markup('self')).toContain('只有它自己');
        expect(markup('trace')).toContain('只留档');
    });

    it('定向名单出现在提示里；没有名单时说明没人被定向', () => {
        expect(markup('self', ['bot-a', 'bot-b'])).toContain('bot-a、bot-b');
        expect(markup('public')).toContain('没有定向接收人');
    });
});
