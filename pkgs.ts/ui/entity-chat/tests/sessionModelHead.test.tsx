// sessionModelHead.test.tsx —— 会话模型面板顶部「当前模型 ↔ 缺省模型」对照卡。
//
// 用户 2026-12-15：两个模型是一级视觉，中间两颗赋值按钮：
//   · 把缺省赋值给当前（重置本会话）；· 把当前赋值给缺省（写 model.yaml）。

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
            onResetDefault={noop}
            {...props}
        />,
    );
}

/** 取某个 aria-label 的那个 <button> 标签串（看不到就返回空串） */
function buttonOf(out: string, label: string): string {
    const at = out.indexOf(`aria-label="${label}"`);
    if (at < 0) return '';
    const start = out.lastIndexOf('<button', at);
    const end = out.indexOf('>', at);
    return start < 0 || end < 0 ? '' : out.slice(start, end + 1);
}

describe('SessionModelHead', () => {
    it('画出当前模型、缺省模型、两颗赋值按钮；顺序 = 当前 → 按钮 → 缺省', () => {
        const out = html({ onOpenDefaultConfig: noop });
        expect(out).toContain('当前模型');
        // 模型键拆两段展示：account@provider 小字 + model 大字（一级视觉）
        expect(out).toContain('main@acme');
        expect(out).toContain('fast');
        expect(out).toContain('缺省模型');
        expect(out).toContain('spare@acme');
        expect(out).toContain('slow');
        expect(out).toContain('把缺省模型赋值给当前模型');
        expect(out).toContain('把当前模型赋值给缺省模型');
        const current = out.indexOf('>当前模型<');
        const left = out.indexOf('aria-label="把缺省模型赋值给当前模型"');
        const right = out.indexOf('aria-label="把当前模型赋值给缺省模型"');
        const fallback = out.indexOf('>缺省模型<');
        expect(current).toBeGreaterThanOrEqual(0);
        expect(left).toBeGreaterThan(current);
        expect(right).toBeGreaterThan(left);
        expect(fallback).toBeGreaterThan(right);
    });

    it('两颗按钮都可用（当前 ≠ 缺省）', () => {
        const out = html();
        // class 里恒带 `disabled:` 变体，所以判的是属性本身
        expect(buttonOf(out, '把缺省模型赋值给当前模型')).not.toMatch(/\sdisabled=""/);
        expect(buttonOf(out, '把当前模型赋值给缺省模型')).not.toMatch(/\sdisabled=""/);
    });

    it('当前 = 缺省时：两颗赋值按钮都禁用', () => {
        const out = html({ current: 'spare@acme/slow' });
        expect(buttonOf(out, '把缺省模型赋值给当前模型')).toMatch(/\sdisabled=""/);
        expect(buttonOf(out, '把当前模型赋值给缺省模型')).toMatch(/\sdisabled=""/);
    });

    it('缺省未设置 / 当前未配置：对应方向禁用且文案说得清', () => {
        const out = html({ current: '', defaultKey: '' });
        expect(out).toContain('未配置');
        expect(out).toContain('未设置');
        expect(buttonOf(out, '把缺省模型赋值给当前模型')).toMatch(/\sdisabled=""/);
        expect(buttonOf(out, '把当前模型赋值给缺省模型')).toMatch(/\sdisabled=""/);
    });

    it('没有配置页回调时没有「去配置」；有回调时画出来', () => {
        expect(html()).not.toContain('打开缺省模型配置页');
        expect(html({ onOpenDefaultConfig: noop })).toContain('打开缺省模型配置页');
    });
});
