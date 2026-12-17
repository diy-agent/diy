// skillCitation.test.tsx —— 用户消息里的内联技能块（u65）：shadcn InlineCitation + hover 卡。
//
// 判据：
//   · 正文里的 `/skill:<名>` 渲染成 inline citation trigger（原文保留，后续文字不被吞）
//   · 没匹配到 skills 的 `/skill:x` 原样是文本（不假装认得出）
//   · hover 卡片内容（path / 正文）不在折叠态 SSR 里平铺出来
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { UserMessageText } from '../src/components/SkillCitation';

const skill = {
    name: 'demo',
    desc: '演示技能',
    path: '/tmp/skills/demo/SKILL.md',
    content: '技能正文秘文',
};

describe('UserMessageText（inline SkillCitation）', () => {
    it('`/skill:demo` 就地变 inline citation，原文与后续文字都在', () => {
        const html = renderToStaticMarkup(
            <UserMessageText text={'/skill:demo\n测试 skill，请输出收到即可'} skills={[skill]} />,
        );
        expect(html).toContain('data-slot="inline-citation-card-trigger"');
        expect(html).toContain('/skill:demo');
        expect(html).toContain('测试 skill，请输出收到即可');
        // 折叠态（未 hover）不平铺 path / 正文
        expect(html).not.toContain('/tmp/skills/demo/SKILL.md');
        expect(html).not.toContain('技能正文秘文');
    });

    it('没匹配到的技能名 / 没有 skills：原样文本', () => {
        const html = renderToStaticMarkup(<UserMessageText text="/skill:other 你好" skills={[skill]} />);
        expect(html).toContain('/skill:other 你好');
        expect(html).not.toContain('inline-citation-card-trigger');
        expect(renderToStaticMarkup(<UserMessageText text="普通一句" />)).toBe('普通一句');
    });
});
