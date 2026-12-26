// mention-menu-display.test.tsx —— u85：输入框 @/# 候选面板的展示口径
// （前缀序号 / 签注名淡色，描述普通色；任务行形如 `@23 项目 - 标题`）。
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import type { MentionCandidate } from '@diy-agent/chat-core';

import { MentionMenu } from '../src/chat-view/composer';

const taskWithParent: MentionCandidate = {
    id: 'task:23',
    name: '23',
    isOwner: false,
    kind: 'task',
    number: 23,
    title: '优化xxx的UI',
    parent: 'diy',
    status: 'open',
};

const taskNoParent: MentionCandidate = {
    id: 'task:24',
    name: '24',
    isOwner: false,
    kind: 'task',
    number: 24,
    title: '无项目任务',
    status: 'open',
};

const requirement: MentionCandidate = {
    id: 'u85',
    name: '85',
    isOwner: false,
    kind: 'requirement',
    number: 85,
    title: '输入框候选面板展示',
    parent: '31',
    status: 'open',
};

function render(candidates: MentionCandidate[]): string {
    return renderToStaticMarkup(
        <MentionMenu candidates={candidates} activeIndex={0} onPick={() => undefined} onHover={() => undefined} />,
    );
}

describe('MentionMenu 展示（u85）', () => {
    it('任务行：前缀 @序号 淡色，描述 项目 - 标题 普通色', () => {
        const html = render([taskWithParent]);
        expect(html).toContain('>@23<');
        expect(html).toContain('>diy - 优化xxx的UI<');
        // 前缀带淡色 token，描述不带（普通色）
        expect(html).toMatch(/<span class="shrink-0 font-mono text-muted-foreground">@23<\/span>/);
        expect(html).toMatch(/<span class="min-w-0 truncate">diy - 优化xxx的UI<\/span>/);
    });

    it('没有项目的任务：描述只给标题，不画多余分隔', () => {
        const html = render([taskNoParent]);
        expect(html).toContain('>@24<');
        expect(html).toContain('>无项目任务<');
        expect(html).not.toContain(' - ');
    });

    it('需求/批行与 # 面板同一读法：前缀淡色、标题普通色', () => {
        const html = render([requirement]);
        expect(html).toMatch(/<span class="shrink-0 font-mono text-muted-foreground">#B31-#R85<\/span>/);
        expect(html).toMatch(/<span class="min-w-0 truncate">输入框候选面板展示<\/span>/);
    });
});
