// refChip.test.tsx —— 统一引用 chip（u94）：href 解析 + 用户消息用 refTokensOf 渲染 RefChip。
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { refFromHref } from '../src/components/RefChip';
import { UserMessageText } from '../src/components/SkillCitation';

describe('refFromHref', () => {
    it('新 ref: 链接 + 旧 scheme 都解成统一的 { type, id }', () => {
        expect(refFromHref('ref:task:task%3At-001')).toEqual({ type: 'task', id: 'task:t-001' });
        expect(refFromHref('ref:workitem:u-1')).toEqual({ type: 'workitem', id: 'u-1' });
        expect(refFromHref('ref:skill:diy-spike')).toEqual({ type: 'skill', id: 'diy-spike' });
        expect(refFromHref('mention:task:task%3At-001')).toEqual({ type: 'task', id: 'task:t-001' });
        expect(refFromHref('mention:12')).toEqual({ type: 'task', number: 12 });
        expect(refFromHref('workitem:u-1')).toEqual({ type: 'workitem', id: 'u-1' });
        expect(refFromHref('goal:3')).toEqual({ type: 'workitem', number: 3 });
        expect(refFromHref('batch:2')).toEqual({ type: 'batch', number: 2 });
        expect(refFromHref('gh:787')).toEqual({ type: 'gh', id: '787' });
        expect(refFromHref('path:docs/testing.md')).toEqual({ type: 'path', id: 'docs/testing.md' });
    });

    it('不是引用的链接（普通 URL / 未知 ref 类型）不解', () => {
        expect(refFromHref('https://example.com/x')).toBeUndefined();
        expect(refFromHref('mailto:a@b.c')).toBeUndefined();
        expect(refFromHref('ref:user:1')).toBeUndefined();
        expect(refFromHref(undefined)).toBeUndefined();
    });
});

describe('UserMessageText 用 refTokensOf 渲染统一 RefChip', () => {
    it('新 ref: 链接 → RefChip（带 refs 快照时出触发块）', () => {
        const html = renderToStaticMarkup(
            <UserMessageText
                text="看 [#12 修复](ref:task:task%3At-001) 和 [#W3 WorkItem](ref:workitem:u-1)"
                refs={[
                    {
                        type: 'task',
                        id: 'task:t-001',
                        label: '#12 修复',
                        number: 12,
                        title: '修复',
                        status: 'open',
                    },
                    { type: 'workitem', id: 'u-1', label: '#W3 WorkItem', number: 3, workitem: 'WorkItem', status: 'open' },
                ]}
            />,
        );
        expect(html).toContain('data-slot="inline-citation-card-trigger"');
        expect(html).toContain('#12 修复');
        expect(html).toContain('#W3 WorkItem');
    });

    it('旧裸文本 #W3 / @1（有 refs / mentions 快照）也经 RefChip 出 chip', () => {
        const html = renderToStaticMarkup(
            <UserMessageText
                text="依赖 #W3 和 @1 两件事"
                mentions={[{ kind: 'task', id: 'task:t-001', number: 1, title: '任务树', status: 'open' }]}
                refs={[{ type: 'workitem', id: 'u-1', label: '#W3', number: 3, workitem: 'WorkItem', status: 'open' }]}
            />,
        );
        expect(html).toContain('data-slot="inline-citation-card-trigger"');
        expect(html).toContain('任务 @1 任务树');
    });

    it('普通文本原样；没快照的号仍出通用 chip（悬停才知有没有）', () => {
        expect(renderToStaticMarkup(<UserMessageText text="普通一句" />)).toBe('普通一句');
        const html = renderToStaticMarkup(<UserMessageText text="#W999 认不出" />);
        expect(html).toContain('data-slot="inline-citation-card-trigger"');
        expect(html).toContain('#W999');
        expect(html).toContain('认不出');
    });
});
