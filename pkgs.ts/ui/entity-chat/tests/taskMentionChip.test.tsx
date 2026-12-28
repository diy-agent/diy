// taskMentionChip.test.tsx —— 消息显示里的 `@<n>` 任务提及 chip（2026-12-20 u34）。
//
// 钉四件事：认得任务才 chip（悬停卡片 + 点击导航）、结构化 mentions 优先（老消息按号现查）、
// 不认得的号保持纯文本、bot 的 Markdown 消息同样 chip 化。

import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

const chats = [
    { id: 'task:t-001', type: 'task', botId: 'b', number: 1, title: '任务树与多会话', status: 'open' },
    { id: 'task:t-002', type: 'task', botId: 'b', number: 2, title: '任务提及列表与 chip', status: 'closed' },
    { id: '019b0000-0000-7000-8000-000000000001', type: 'project', botId: 'b', name: 'notes' },
];

vi.mock('../src/store', async () => {
    const actual = await vi.importActual<Record<string, unknown>>('../src/store');
    return {
        ...actual,
        useChats: () => chats,
    };
});

const { UserMessageText } = await import('../src/components/SkillCitation');
const { Markdown } = await import('../src/components/Markdown');

describe('UserMessageText：@<n> 任务提及', () => {
    it('结构化 mentions 命中时渲染成 chip（悬停卡片显示 编号 / 标题）', () => {
        const html = renderToStaticMarkup(
            <UserMessageText
                text="@1 发消息给他问他在干啥"
                mentions={[
                    { kind: 'task', number: 1, id: 'task:t-001', title: '任务树与多会话', status: 'open' },
                ]}
            />,
        );
        expect(html).toContain('@1');
        expect(html).toContain('inline-citation-card-trigger');
        expect(html).toContain('任务 @1 任务树与多会话');
        expect(html).toContain('发消息给他问他在干啥');
    });

    it('老消息（没有结构化 mentions）按任务号现查也能 chip 化', () => {
        const html = renderToStaticMarkup(<UserMessageText text="看下 @2 那条" />);
        expect(html).toContain('@2');
        expect(html).toContain('任务 @2 任务提及列表与 chip');
    });

    it('不认得的号保持纯文本（没有卡片）', () => {
        const html = renderToStaticMarkup(<UserMessageText text="@99 不存在" />);
        expect(html).toContain('@99');
        expect(html).not.toContain('inline-citation-card-trigger');
    });

    it('结构化 mention 的任务已不在列表时按快照仍能 chip', () => {
        const html = renderToStaticMarkup(
            <UserMessageText
                text="@9 看下"
                mentions={[{ kind: 'task', number: 9, id: 'task:t-009', title: '已删任务', status: 'closed' }]}
            />,
        );
        expect(html).toContain('任务 @9 已删任务');
    });
});

describe('Markdown（bot 消息）：@<n> 也 chip 化', () => {
    it('`@1` 渲染成任务 chip', () => {
        const html = renderToStaticMarkup(<Markdown text="@1 看下这个任务" />);
        expect(html).toContain('@1');
        expect(html).toContain('inline-citation-card-trigger');
        expect(html).toContain('任务 @1 任务树与多会话');
    });
});

describe('UserMessageText：富文本提及记号 `[显示](mention:<type>:<id>)`（u41）', () => {
    it('任务提及按 type+id 渲染成 chip（编码后的 id 解码回读）', () => {
        const html = renderToStaticMarkup(
            <UserMessageText
                text="看下 [@2](mention:task:task%3At-002) 那条"
                mentions={[{ kind: 'task', id: 'task:t-002', number: 2, title: '任务提及列表与 chip', status: 'closed' }]}
            />,
        );
        expect(html).toContain('@2');
        expect(html).toContain('inline-citation-card-trigger');
        expect(html).toContain('任务 @2 任务提及列表与 chip');
        expect(html).not.toContain('mention:task');
    });

    it('项目提及渲染成 chip（按 id 现查 chats）', () => {
        const html = renderToStaticMarkup(
            <UserMessageText text="[ @notes ](mention:project:019b0000-0000-7000-8000-000000000001) 里查" />,
        );
        expect(html).toContain('@notes');
        expect(html).toContain('inline-citation-card-trigger');
        expect(html).toContain('项目');
    });

    it('Markdown 里的提及链接（bot 消息）同样 chip 化', () => {
        const html = renderToStaticMarkup(
            <Markdown text="[@1](mention:task:task%3At-001) 与 [@notes](mention:project:019b0000-0000-7000-8000-000000000001)" />,
        );
        expect(html).toContain('任务 @1 任务树与多会话');
        expect(html).toContain('@notes');
        expect(html).toContain('inline-citation-card-trigger');
    });
});
