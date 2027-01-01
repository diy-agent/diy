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
                    path: '/Users/you/.agents/skills/diy-spike/SKILL.md',
                }}
            />,
        );
        // 高亮组件始终包一层固定 span（#312 u6 抗第三方改写），按纯文本核对命令串
        expect(html.replace(/<[^>]+>/g, '')).toContain('/skill:diy-spike');
        expect(html).toContain('global');
        expect(html).toContain('/Users/you/.agents/skills/diy-spike/SKILL.md');
        expect(html).toContain(desc);
        expect(html).toContain('Enter / Tab 插入');
    });

    it('带搜索词命中区间时 name / desc 都高亮（u89）', () => {
        const html = renderToStaticMarkup(
            <SkillDetailPane
                skill={{
                    name: 'diy-spike',
                    desc: '试探性开发（可选步骤）',
                    source: 'global',
                    path: '/x/SKILL.md',
                }}
                nameRanges={[[0, 2]]}
                descRanges={[[0, 2]]}
            />,
        );
        expect(html).toMatch(/<mark[^>]*>diy<\/mark>/);
        expect(html).toMatch(/<mark[^>]*>试探性<\/mark>/);
    });

    it('没有描述时给占位文案', () => {
        const html = renderToStaticMarkup(<SkillDetailPane skill={{ name: 'empty', desc: '' }} />);
        expect(html).toContain('这个技能没有写描述');
    });
});
