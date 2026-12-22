// skill-detail-pane.test.tsx —— slash 半屏弹层右侧详情区（u84）的静态渲染。
//
// 判据：选中技能时右侧给出命令 / 来源 / 路径 / 完整描述（描述不截断）。
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { SkillDetailPane } from '../src/chat-view/composer';

describe('SkillDetailPane', () => {
    it('显示 /skill:<名>、来源、路径与完整描述', () => {
        const desc = '很长的描述'.repeat(20);
        const html = renderToStaticMarkup(
            <SkillDetailPane
                skill={{
                    name: 'diy-spike',
                    desc,
                    source: 'global',
                    path: '/Users/ccc/.agents/skills/diy-spike/SKILL.md',
                }}
            />,
        );
        expect(html).toContain('/skill:diy-spike');
        expect(html).toContain('global');
        expect(html).toContain('/Users/ccc/.agents/skills/diy-spike/SKILL.md');
        expect(html).toContain(desc);
        expect(html).toContain('Enter / Tab 插入');
    });

    it('没有描述时给占位文案', () => {
        const html = renderToStaticMarkup(<SkillDetailPane skill={{ name: 'empty', desc: '' }} />);
        expect(html).toContain('这个技能没有写描述');
    });
});
