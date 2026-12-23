// presentation.test.ts —— 呈现策略的**参数化契约测试**（2026-12-18 用户）：
// 同一份上下文内容，换「放 system / 放首条 user 消息」的策略，段内缓存不变式都要成立：
//   · system / 首条 user 在段内逐字不变；
//   · 变量变化只追加一条 user 增量（旧消息是新消息的逐条字节前缀）；
//   · 重启同段（同策略 + help 指纹一致）逐字复用；
//   · 换段（reset）之后才重建。
//
// 读法：`describe.each(PRESENTATION_STRATEGIES)` 三个策略跑同一套断言 —— 这就是
// 「上下文树不绑死消息落点」的验证。

import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { PRESENTATION_STRATEGIES, type PresentationStrategy } from '../src/presentation';
import { createContextSession } from '../src/session';
import { assertWireContinuity, type WireStep } from '../src/testing/wire';

const schema = z.object({
    task: z.object({ state: z.string(), title: z.string() }),
    self: z.object({ tokens: z.number() }),
});

function openFor(strategy: PresentationStrategy, overrides: { initial?: Record<string, never> } = {}) {
    const state = { task: { state: 'open', title: '标题样例甲' }, self: { tokens: 1 } };
    const ctx = createContextSession({
        providers: [
            { key: 'task', provide: () => ({ ...state.task }) },
            { key: 'self', provide: () => ({ ...state.self }) },
        ],
        schema,
        presentation: strategy,
        ...overrides.initial,
    });
    const open = ctx.open();
    return { state, ctx, open };
}

/** 文本里出现的 JSON 对象顶层键（system / 首条 user 都是紧凑 JSON 信封） */
function topKeysOf(text: string): Set<string> {
    const keys = new Set<string>();
    for (const chunk of text.split('\n')) {
        const t = chunk.trim();
        if (!t.startsWith('{')) continue;
        try {
            const v = JSON.parse(t) as Record<string, unknown>;
            for (const k of Object.keys(v)) keys.add(k);
        } catch {
            /* 非 JSON 片段 */
        }
    }
    return keys;
}

/** 模拟宿主把内容装成一条真实请求（system + messages；空 system 直接缺席） */
function wireOf(system: string, messages: readonly unknown[]): WireStep {
    return {
        system,
        messages: [...(system === '' ? [] : [{ role: 'system', content: system }]), ...messages],
    };
}

describe.each(PRESENTATION_STRATEGIES)('呈现策略 = %s', (strategy) => {
    it('首布局：内容落在该策略的位置上（不丢内容）', () => {
        const { ctx, open } = openFor(strategy);
        const all = `${open.system}\n${open.initialUser ?? ''}`;
        const allKeys = topKeysOf(all);
        expect(allKeys.has('help')).toBe(true);
        expect(allKeys.has('vars')).toBe(true);
        expect(all).toContain('标题样例甲');
        if (strategy === 'envelope-in-system') {
            const keys = topKeysOf(open.system);
            expect(keys.has('help')).toBe(true);
            expect(keys.has('vars')).toBe(true);
            expect(open.initialUser).toBeNull();
        } else if (strategy === 'help-in-system') {
            // system 只拿到 help 段（变量树的值不在 system 里）；变量树全量在首条 user
            expect(topKeysOf(open.system).has('help')).toBe(true);
            expect(topKeysOf(open.system).has('vars')).toBe(false);
            expect(open.system).not.toContain('标题样例甲');
            const userKeys = topKeysOf(open.initialUser ?? '');
            expect(userKeys.has('vars')).toBe(true);
            expect(userKeys.has('help')).toBe(false);
            expect(open.initialUser).toContain('标题样例甲');
        } else {
            expect(open.system).toBe('');
            const userKeys = topKeysOf(open.initialUser ?? '');
            expect(userKeys.has('help')).toBe(true);
            expect(userKeys.has('vars')).toBe(true);
        }
        expect(ctx.presentation).toBe(strategy);
    });

    it('段内改变量：system / 首条 user 逐字不变，只追加一条 user 增量（前缀连续）', () => {
        const { ctx, state, open } = openFor(strategy);
        ctx.step();
        ctx.commit();

        const firstMessages = open.initialUser === null ? [] : [{ role: 'user', content: open.initialUser }];
        const prevWire = wireOf(open.system, firstMessages);

        state.task.state = 'closed';
        const delta = ctx.step();
        expect(delta.delta?.paths).toEqual(['task.state']);
        expect(delta.user).toContain('closed');
        expect(delta.user).not.toContain('标题样例甲');
        ctx.commit();

        // system / 首条 user 都没动
        expect(ctx.system).toBe(open.system);
        expect(ctx.initialUser).toBe(open.initialUser);

        // 逐条字节前缀连续：只追加了一条 user
        const nextWire = wireOf(ctx.system, [...firstMessages, { role: 'user', content: delta.user }]);
        expect(() => assertWireContinuity(prevWire, nextWire, { maxAdded: 1 })).not.toThrow();
    });

    it('没变化不发消息（空串 ≠ 一条空消息）', () => {
        const { ctx } = openFor(strategy);
        ctx.step();
        ctx.commit();
        const d = ctx.step();
        expect(d.delta?.paths).toEqual([]);
        expect(d.user).toBe('');
    });

    it('重启恢复：同策略 + 同 help 指纹 → system / 首条 user / cursor 逐字复用；离开期间只补增量', () => {
        const state = { task: { state: 'open', title: '标题样例甲' }, self: { tokens: 1 } };
        const providers = [
            { key: 'task', provide: () => ({ ...state.task }) },
            { key: 'self', provide: () => ({ ...state.self }) },
        ];
        const make = (strategy2: PresentationStrategy, extra: Record<string, unknown> = {}) =>
            createContextSession({
                providers,
                schema,
                presentation: strategy2,
                ...extra,
            });
        const first = make(strategy);
        const opened = first.open();
        first.step();
        first.commit();
        const persisted = {
            initialSnapshot: first.snapshot!,
            initialSystem: opened.system,
            initialPresentation: strategy,
            initialHelpSig: opened.helpSig,
            initialUser: opened.initialUser,
        };

        // 离开期间变量变了
        state.task.state = 'closed';

        const resumed = make(strategy, persisted);
        const reopened = resumed.open();
        expect(reopened.system).toBe(opened.system);
        expect(reopened.initialUser).toBe(opened.initialUser);
        const delta = resumed.step();
        expect(delta.delta?.paths).toEqual(['task.state']);
        expect(delta.user).toContain('closed');
        resumed.commit();
        expect(resumed.system).toBe(opened.system);
    });

    it('换策略 / help 变了 = 换段（不复用旧布局）', () => {
        const state = { task: { state: 'open', title: '标题样例甲' }, self: { tokens: 1 } };
        const providers = [{ key: 'task', provide: () => ({ ...state.task }) }];
        const schemaOne = z.object({ task: z.object({ state: z.string(), title: z.string() }) });
        const first = createContextSession({
            providers,
            schema: schemaOne,
            presentation: 'envelope-in-system',
        });
        const opened = first.open();
        first.step();
        first.commit();
        const persisted = {
            initialSnapshot: first.snapshot!,
            initialSystem: opened.system,
            initialPresentation: 'envelope-in-system' as PresentationStrategy,
            initialHelpSig: opened.helpSig,
            initialUser: opened.initialUser,
        };
        // 策略切成 help-in-system：旧 system 不再复用，按新策略重建
        const switched = createContextSession({
            providers,
            schema: schemaOne,
            presentation: 'help-in-system',
            ...persisted,
        });
        const reopened = switched.open();
        expect(reopened.system).not.toBe(opened.system);
        // help-in-system：system 里只有 help（没有变量树的值）；变量树在 initialUser
        expect(reopened.system).not.toContain('标题样例甲');
        expect(topKeysOf(reopened.initialUser ?? '').has('vars')).toBe(true);
        expect(reopened.initialUser).toContain('标题样例甲');
    });

    it('reset 后才重建：段内旧值被打包成新全量快照', () => {
        const { ctx, state, open } = openFor(strategy);
        ctx.step();
        ctx.commit();
        state.task.title = '标题样例乙';
        ctx.reset();
        const next = ctx.open();
        const all = `${next.system}\n${next.initialUser ?? ''}`;
        expect(all).toContain('标题样例乙');
        expect(all).not.toBe(`${open.system}\n${open.initialUser ?? ''}`);
        // reset 后新段首 step 没有「旧值 vs 新值」的差值（cursor 已取当前全量）
        expect(ctx.step().user).toBe('');
    });
});
