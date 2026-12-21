// costAlertBanner.test.tsx —— 标题栏下方的「我们破坏缓存（bug）」横幅。
//
// 2026-12-21 用户：这类错误以前只是输入框 cost chip 上一个隐蔽的小红点，要升级成
// 标题栏下的横幅式错误提示。钉住：
//   1. bug.n > 0 → 出横幅（role="alert"、次数、多付金额）；
//   2. 只有 warn（服务商侧未命中）或 0 次 → 不出横幅（不误报成我们的 bug）。
/** @vitest-environment happy-dom */

import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

import type { Chat } from '../src/model';

const alert = { value: null as { total: number; bug: { n: number; wasted: number }; warn: { n: number; wasted: number } } | null };

vi.mock('../src/components/cost-alert', () => ({ useCostAlert: () => alert.value }));

const { CostAlertBanner } = await import('../src/components/CostAlertBanner');

const chat = { id: 'c1', title: 't', type: 'task' } as unknown as Chat;

describe('成本 bug 横幅', () => {
    it('bug.n > 0 → 渲染横幅（次数 + 多付 + 看花费分析入口）', () => {
        alert.value = { total: 10, bug: { n: 1, wasted: 0.0191 }, warn: { n: 0, wasted: 0 } };
        const html = renderToStaticMarkup(<CostAlertBanner chat={chat} />);
        expect(html).toContain('role="alert"');
        expect(html).toContain('data-testid="cost-bug-banner"');
        expect(html).toContain('我们破坏缓存 1 次');
        expect(html).toContain('看花费分析');
    });

    it('没有 bug（0 次或只有 warn）→ 不渲染', () => {
        alert.value = { total: 10, bug: { n: 0, wasted: 0 }, warn: { n: 3, wasted: 0.05 } };
        expect(renderToStaticMarkup(<CostAlertBanner chat={chat} />)).toBe('');
        alert.value = null;
        expect(renderToStaticMarkup(<CostAlertBanner chat={chat} />)).toBe('');
    });
});
