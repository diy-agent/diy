// @vitest-environment happy-dom
// page-guide.test.ts —— 让 agent 指路：找元素 → 滚动 + 高亮 + 悬浮箭头气泡。

import { afterEach, describe, expect, it } from 'vitest';

import { dismissPageGuide, findGuideTarget, guidePage } from '@diy-agent/agent-ui';

afterEach(() => {
    dismissPageGuide();
    document.body.innerHTML = '';
});

describe('findGuideTarget（按文字找目标）', () => {
    it('交互元素优先、精确优于包含、文本短的优先', () => {
        document.body.innerHTML = `
            <div>本次要做的 2 项：开始迁移（说明文字）</div>
            <button>开始迁移</button>
            <button>开始</button>`;
        expect(findGuideTarget('开始迁移')?.tagName).toBe('BUTTON');
        expect(findGuideTarget('开始迁移')?.textContent).toBe('开始迁移');
    });

    it('aria-label / placeholder 也能命中；隐藏元素不算；找不到返回 null', () => {
        document.body.innerHTML = `
            <button aria-label="收起迁移助手"></button>
            <input placeholder="问迁移助手…" />
            <button hidden>开始迁移</button>`;
        expect(findGuideTarget('收起迁移助手')?.getAttribute('aria-label')).toBe('收起迁移助手');
        expect(findGuideTarget('问迁移助手')?.tagName).toBe('INPUT');
        expect(findGuideTarget('开始迁移')).toBeNull();
    });
});

describe('guidePage（滚动 + 高亮 + 悬浮箭头气泡）', () => {
    it('找到目标：画高亮框 + 气泡（带 note 与箭头），返回 found + matched', () => {
        document.body.innerHTML = `<button>开始迁移</button>`;
        const result = guidePage({ text: '开始迁移', note: '点这里开始跑迁移', durationMs: 0 });
        expect(result.found).toBe(true);
        expect(result.matched).toContain('开始迁移');
        const layer = document.querySelector('[data-page-guide]');
        expect(layer).not.toBeNull();
        expect(layer?.querySelector('[data-page-guide-box]')).not.toBeNull();
        const note = layer?.querySelector('[data-page-guide-note]');
        expect(note?.textContent).toBe('点这里开始跑迁移');
        expect(note?.querySelector('span[aria-hidden="true"]')).not.toBeNull();
    });

    it('没 note 用缺省「点这里」；找不到不发高亮、返回 found:false', () => {
        document.body.innerHTML = `<button>看详情</button>`;
        const ok = guidePage({ text: '看详情', durationMs: 0 });
        expect(ok.found).toBe(true);
        expect(document.querySelector('[data-page-guide-note]')?.textContent).toBe('点这里');

        const missing = guidePage({ text: '根本没有这个' });
        expect(missing.found).toBe(false);
        expect(document.querySelector('[data-page-guide]')).toBeNull();
    });

    it('多步（长页面）：steps 每步一个高亮框 + 大号 1/2/3 徽标 + 各自气泡；缺的跳过并回报', () => {
        document.body.innerHTML = `<button>开始迁移</button><button>看详情</button>`;
        const result = guidePage({
            steps: [
                { text: '开始迁移', note: '先点这里开始跑' },
                { text: '不存在的焦点', note: '找不到' },
                { text: '看详情', note: '展开看具体计划' },
            ],
            durationMs: 0,
        });
        expect(result.found).toBe(true);
        expect(result.steps?.map((step) => `${step.badge}:${String(step.found)}`)).toEqual([
            '1:true',
            '2:false',
            '3:true',
        ]);
        expect(document.querySelectorAll('[data-page-guide-box]')).toHaveLength(2);
        const badges = Array.from(document.querySelectorAll('[data-page-guide-badge]')).map((el) => el.textContent);
        expect(badges).toEqual(['1', '3']);
        const notes = Array.from(document.querySelectorAll('[data-page-guide-note]')).map((el) => el.textContent);
        expect(notes).toEqual(['先点这里开始跑', '展开看具体计划']);
    });

    it('多步缺省气泡「第 N 步」；全部找不到时 found:false', () => {
        document.body.innerHTML = `<button>开始迁移</button>`;
        const ok = guidePage({ steps: [{ text: '开始迁移' }], durationMs: 0 });
        expect(ok.steps).toEqual([{ badge: '1', found: true, matched: '开始迁移' }]);
        expect(document.querySelector('[data-page-guide-note]')?.textContent).toBe('第 1 步');

        const none = guidePage({ steps: [{ text: '根本没有' }] });
        expect(none.found).toBe(false);
        expect(document.querySelector('[data-page-guide]')).toBeNull();
    });

    it('新的一次指导会替换旧的（同页只留一份）；dismiss 可清掉', () => {
        document.body.innerHTML = `<button>甲</button><button>乙</button>`;
        guidePage({ text: '甲', durationMs: 0 });
        guidePage({ text: '乙', durationMs: 0 });
        expect(document.querySelectorAll('[data-page-guide]')).toHaveLength(1);
        expect(document.querySelector('[data-page-guide-note]')?.textContent).toBe('点这里');
        dismissPageGuide();
        expect(document.querySelector('[data-page-guide]')).toBeNull();
    });
});
