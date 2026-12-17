// messageSkills.test.tsx —— 消息上的技能附属组件（u64）。
//
// 判据：默认折叠只露名称/说明（不渲染 path 与正文）；没有技能引用时不占空间。
// 展开交互（点击）SSR 测不到，这里钉初始（折叠）形态。
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { MessageSkills } from '../src/components/MessageSkills';

describe('MessageSkills', () => {
    it('默认折叠：只露名称 / 说明，不渲染 path 与正文', () => {
        const html = renderToStaticMarkup(
            <MessageSkills
                skills={[{ name: 'demo', desc: '演示技能', path: '/tmp/skills/demo/SKILL.md', content: '正文秘文' }]}
            />,
        );
        expect(html).toContain('demo');
        expect(html).toContain('演示技能');
        expect(html).toContain('aria-expanded="false"');
        expect(html).not.toContain('/tmp/skills/demo/SKILL.md');
        expect(html).not.toContain('正文秘文');
    });

    it('没有技能引用 → 渲染为空', () => {
        expect(renderToStaticMarkup(<MessageSkills />)).toBe('');
        expect(renderToStaticMarkup(<MessageSkills skills={[]} />)).toBe('');
    });
});
