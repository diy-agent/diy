// rawReconcile.test.ts —— 「界面上显示的 system 与真正发出去的」怎么判（u49）。
//
// 判据（用户 2026-12-10：「我要对比是否真的系统上下文内容」）：
//   X1 两边一致 ⇒ same（带字节与行数）
//   X2 本机更小 ⇒ truncated（不许说成 differ —— 那是截断，不是另一个版本）
//   X3 本机无正文 ⇒ no-local（不假装对过）
//   X4 原件没有 system 消息 ⇒ no-raw
//   X5 两边都全但内容不同 ⇒ differ + 首个差异行号
//   X6 原件解不出结构（不是 JSON）⇒ undefined，不抛

import { describe, expect, it } from 'vitest';

import { firstDiffLine, reconcileSystem, shapeOfRawBody } from '../src/lib/raw-reconcile';

const SYSTEM = '你是「diy」。\n工程视角：先结论。\nhelp:\n  about: |-\n    YAML 信封';

describe('X1/X3/X4/X5 对账判定', () => {
    it('X1 逐字一致 ⇒ same（带字节与行数）', () => {
        const verdict = reconcileSystem(SYSTEM, SYSTEM);
        expect(verdict.kind).toBe('same');
        if (verdict.kind !== 'same') return;
        expect(verdict.bytes).toBe(new TextEncoder().encode(SYSTEM).length);
        expect(verdict.lines).toBe(5);
    });

    it('X2 本机更小（span 截断）⇒ truncated，而不是 differ', () => {
        const verdict = reconcileSystem(SYSTEM, SYSTEM.slice(0, 10));
        expect(verdict.kind).toBe('truncated');
        if (verdict.kind !== 'truncated') return;
        expect(verdict.rawBytes).toBeGreaterThan(verdict.localBytes);
        expect(verdict.rawLines).toBe(5);
    });

    it('X3 本机没正文 ⇒ no-local', () => {
        expect(reconcileSystem(SYSTEM, undefined).kind).toBe('no-local');
        expect(reconcileSystem(SYSTEM, '').kind).toBe('no-local');
    });

    it('X4 原件没有 system 消息 ⇒ no-raw（带本机字节数）', () => {
        const verdict = reconcileSystem(undefined, SYSTEM);
        expect(verdict.kind).toBe('no-raw');
        if (verdict.kind === 'no-raw') expect(verdict.localBytes).toBeGreaterThan(0);
    });

    it('X5 都全但内容不同 ⇒ differ + 首个差异行', () => {
        const other = SYSTEM.replace('先结论。', '先理由。');
        const verdict = reconcileSystem(other, SYSTEM);
        expect(verdict.kind).toBe('differ');
        if (verdict.kind !== 'differ') return;
        expect(verdict.firstLine).toBe(2);
        expect(firstDiffLine('a\nb', 'a\nb')).toBe(0);
    });
});

describe('X6 解析原件', () => {
    it('取出 system / 消息条数 / 工具个数', () => {
        const body = JSON.stringify({
            model: 'm',
            messages: [
                { role: 'system', content: 'S' },
                { role: 'user', content: 'U' },
            ],
            tools: [{ name: 'a' }, { name: 'b' }],
        });
        expect(shapeOfRawBody(body)).toEqual({ system: 'S', messages: 2, tools: 2 });
    });

    it('顶层 system 字段（内容仓重组形状）也认得出 —— 不在 messages 里不算没有', () => {
        const body = JSON.stringify({
            model: 'm',
            system: 'S',
            messages: [{ role: 'user', content: 'U' }],
            tools: [{ name: 'a' }],
        });
        expect(shapeOfRawBody(body)).toEqual({ system: 'S', messages: 1, tools: 1 });
    });

    it('不是 JSON ⇒ undefined（不抛）', () => {
        expect(shapeOfRawBody('<html>502</html>')).toBeUndefined();
    });

    it('system 的 content 是数组（多段）⇒ 不带 system，但不崩', () => {
        const body = JSON.stringify({ messages: [{ role: 'system', content: [{ type: 'text', text: 'x' }] }] });
        const shape = shapeOfRawBody(body);
        expect(shape?.system).toBeUndefined();
        expect(shape?.messages).toBe(1);
    });
});
