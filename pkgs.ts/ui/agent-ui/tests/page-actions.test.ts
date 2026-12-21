// @vitest-environment happy-dom
// page-actions.test.ts —— 让 agent 在页面上真操作：按文字点击 / 滚动定位。

import { describe, expect, it } from 'vitest';

import { runPageAction } from '@diy-agent/agent-ui';

describe('runPageAction（click / scroll）', () => {
    it('click：按可见文字找到按钮并触发 onclick', () => {
        document.body.innerHTML = `<button>已迁移 132 项 展开</button><div id="out">折叠</div>`;
        const button = document.querySelector('button');
        if (button !== null) {
            (button as HTMLButtonElement).onclick = () => {
                const out = document.getElementById('out');
                if (out !== null) out.textContent = '已展开';
            };
        }
        const result = runPageAction({ action: 'click', text: '已迁移 132 项' });
        expect(result.ok).toBe(true);
        expect(result.matched).toContain('已迁移');
        expect(document.getElementById('out')?.textContent).toBe('已展开');
    });

    it('click：找不到 → ok:false + 说清哪个没找到', () => {
        document.body.innerHTML = `<button>开始迁移</button>`;
        const result = runPageAction({ action: 'click', text: '展开' });
        expect(result.ok).toBe(false);
        expect(result.error).toContain('找不到');
    });

    it('scroll：按文字滚到该元素；to=bottom 滚到页底', () => {
        document.body.innerHTML = `<div>长页面</div><div id="target">最后一项</div>`;
        const target = document.getElementById('target');
        let scrolled = false;
        if (target !== null) {
            (target as HTMLElement).scrollIntoView = () => {
                scrolled = true;
            };
        }
        const byText = runPageAction({ action: 'scroll', text: '最后一项' });
        expect(byText.ok).toBe(true);
        expect(scrolled).toBe(true);

        const toBottom = runPageAction({ action: 'scroll', to: 'bottom' });
        expect(toBottom.ok).toBe(true);
        expect(toBottom.matched).toBe('bottom');

        const missing = runPageAction({ action: 'scroll', text: '根本没有' });
        expect(missing.ok).toBe(false);
    });
});
