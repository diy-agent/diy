// sessionModelHead.test.tsx —— 会话模型面板顶部那一条（当前模型 → 缺省模型）。
//
// 用户 2026-12-15 的要求：在会话的选择模型 UI 里
//   · 显示当前模型；
//   · 后面跟一个「缺省模型」的配置链接（可点去配置页）；
//   · 两者中间一个箭头 = 「把当前模型设为缺省模型」。

import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { SessionModelHead } from '../src/components/BotConfigChip';

const noop = (): void => undefined;

function html(props: Partial<React.ComponentProps<typeof SessionModelHead>> = {}): string {
    return renderToStaticMarkup(
        <SessionModelHead
            current="main@acme/fast"
            defaultKey="spare@acme/slow"
            onSetDefault={noop}
            {...props}
        />,
    );
}

describe('SessionModelHead', () => {
    it('画出当前模型、箭头、缺省模型（含配置链接）', () => {
        const out = html({ onOpenDefaultConfig: noop, onResetDefault: noop });
        expect(out).toContain('当前模型');
        expect(out).toContain('main@acme/fast');
        expect(out).toContain('缺省模型');
        expect(out).toContain('spare@acme/slow');
        expect(out).toContain('→');
        expect(out).toContain('打开缺省模型配置页');
        expect(out).toContain('重置为缺省');
        // 顺序：当前模型 → 箭头 → 缺省模型（看可见的标签，不看 title / aria-label 里的字）
        const current = out.indexOf('>当前模型<');
        const arrow = out.indexOf('>→<');
        const fallback = out.indexOf('>缺省模型<');
        expect(current).toBeGreaterThanOrEqual(0);
        expect(arrow).toBeGreaterThan(current);
        expect(fallback).toBeGreaterThan(arrow);
    });

    it('当前模型 = 缺省时：箭头禁用、不画「重置为缺省」', () => {
        const out = html({ current: 'spare@acme/slow', onResetDefault: noop });
        expect(out).toContain('disabled');
        expect(out).not.toContain('重置为缺省');
    });

    it('没有配置页回调时「缺省模型」不是链接；缺省未设置也说得清楚', () => {
        const out = html({ defaultKey: '' });
        expect(out).toContain('未设置');
        expect(out).not.toContain('打开缺省模型配置页');
    });
});
