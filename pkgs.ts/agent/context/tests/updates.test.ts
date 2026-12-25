import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { createContextSession } from '../src/session';
import { DEFAULT_PRESENTATION_STRATEGY } from '../src/presentation';
import type { ChangePolicies, ChangePolicy } from '../src/change-policy';

/** 最小契约：journal（entries 数组）+ task.state（对照组走 vars 增量） */
const schema = z.object({
    journal: z
        .object({ entries: z.array(z.object({ at: z.string(), kind: z.string(), text: z.string() })) })
        .optional(),
    task: z.object({ state: z.string() }),
});

interface State {
    entries: Array<{ at: string; kind: string; text: string }>;
    state: string;
}

function make(initial?: State, policies?: ChangePolicies) {
    const state: State = initial ?? {
        entries: [{ at: '2026-12-25 10:00', kind: 'progress', text: '第一条' }],
        state: 'open',
    };
    const providers = [
        { key: 'journal', provide: () => (state.entries.length === 0 ? undefined : { entries: state.entries }) },
        { key: 'task', provide: () => ({ state: state.state }) },
    ];
    const ctx = createContextSession({
        presentation: DEFAULT_PRESENTATION_STRATEGY,
        providers,
        schema,
        ...(policies === undefined ? {} : { changePolicies: policies }),
    });
    return { state, ctx };
}

/** journal 的纯追加策略（与 entity-runtime 的 journalChangePolicy 同口径的测试版） */
const journalAppendPolicy: ChangePolicy = (change) => {
    if (change.kind === 'remove') return { via: 'updates', items: [{ op: 'deleted', path: change.path }] };
    const prev = (change.prev as { entries?: unknown } | undefined)?.entries;
    const next = (change.next as { entries?: unknown } | undefined)?.entries;
    if (!Array.isArray(prev) || !Array.isArray(next)) return { via: 'vars' };
    if (next.length <= prev.length) return { via: 'vars' };
    for (let i = 0; i < prev.length; i++) {
        if (JSON.stringify(prev[i]) !== JSON.stringify(next[i])) return { via: 'vars' };
    }
    return {
        via: 'updates',
        items: [{ op: 'added', path: change.path, value: next.slice(prev.length).map((e) => ({ ...(e as object) })) }],
    };
};

const policiesOf = (...entries: Array<[string, ChangePolicy]>): ChangePolicies => new Map(entries);

describe('updates 段（u34：变更策略路由）', () => {
    it('无策略：行为与旧版逐字节一致（vars 增量，无 updates 段）', () => {
        const { ctx, state } = make();
        const open = ctx.open();
        expect(open.system).not.toContain('"updates"');
        ctx.step();
        ctx.commit();

        state.state = 'closed';
        const step = ctx.step();
        expect(step.user).toContain('"vars"');
        expect(step.user).not.toContain('"updates"');
        expect(step.delta?.updates).toEqual([]);
        expect(step.delta?.varsPaths).toEqual(['task.state']);
    });

    it('journal 纯追加：翻译成 updates added，不重投整个 entries，也不出现 vars', () => {
        const { ctx, state } = make(undefined, policiesOf(['journal', journalAppendPolicy]));
        ctx.open();
        ctx.step();
        ctx.commit();

        const entry = { at: '2026-12-25 11:00', kind: 'decision', text: '新结论' };
        state.entries = [...state.entries, entry];
        const step = ctx.step();
        expect(step.delta?.updates).toEqual([{ op: 'added', path: 'journal', value: [entry] }]);
        expect(step.delta?.varsPaths).toEqual([]);
        expect(step.delta?.paths).toEqual(['journal']);
        const parsed = JSON.parse(step.user) as Record<string, unknown>;
        expect(Object.keys(parsed)).toEqual(['updates']);
        expect(step.user).not.toContain('第一条');
        expect(step.user).toContain('新结论');
        ctx.commit();
    });

    it('journal 被改写 / 截断（不是完整前缀）→ 回退原 vars 增量（完整新值）', () => {
        const { ctx, state } = make(undefined, policiesOf(['journal', journalAppendPolicy]));
        ctx.open();
        ctx.step();
        ctx.commit();

        state.entries = [{ at: '2026-12-25 11:00', kind: 'learn', text: '换掉了旧条目' }];
        const step = ctx.step();
        expect(step.delta?.updates).toEqual([]);
        expect(step.delta?.varsPaths).toEqual(['journal']);
        expect(step.user).toContain('"vars"');
        expect(step.user).toContain('换掉了旧条目');
        expect(step.user).not.toContain('"updates"');
    });

    it('同一步三种变化混合：走 updates 的与走 vars 的同条、键序 vars → updates', () => {
        const { ctx, state } = make(undefined, policiesOf(['journal', journalAppendPolicy]));
        ctx.open();
        ctx.step();
        ctx.commit();

        const entry = { at: '2026-12-25 12:00', kind: 'progress', text: '又有新条目' };
        state.entries = [...state.entries, entry];
        state.state = 'closed';
        const step = ctx.step();
        expect(step.delta?.varsPaths).toEqual(['task.state']);
        expect(step.delta?.updates).toEqual([{ op: 'added', path: 'journal', value: [entry] }]);
        expect(step.delta?.paths).toEqual(['journal', 'task.state']);
        const parsed = JSON.parse(step.user) as Record<string, unknown>;
        expect(Object.keys(parsed)).toEqual(['vars', 'updates']);
        expect(step.user.startsWith('{"vars":')).toBe(true);
    });

    it('策略抛错 / 返回空 → 回退 vars（绝不静默丢变化）', () => {
        const throwing: ChangePolicy = () => {
            throw new Error('boom');
        };
        const empty: ChangePolicy = () => ({ via: 'updates', items: [] });
        const { ctx, state } = make(undefined, policiesOf(['journal', throwing], ['task', empty]));
        ctx.open();
        ctx.step();
        ctx.commit();

        state.entries = [...state.entries, { at: '2026-12-25 12:30', kind: 'learn', text: '加了' }];
        state.state = 'closed';
        const step = ctx.step();
        expect(step.delta?.updates).toEqual([]);
        expect(step.delta?.varsPaths).toEqual(['journal', 'task.state']);
        expect(step.user).toContain('"vars"');
        expect(step.user).not.toContain('"updates"');
    });

    it('journal 整节消失（remove）→ 策略可给 deleted 事件', () => {
        const { ctx, state } = make(undefined, policiesOf(['journal', journalAppendPolicy]));
        ctx.open();
        ctx.step();
        ctx.commit();

        state.entries = [];
        const step = ctx.step();
        expect(step.delta?.updates).toEqual([{ op: 'deleted', path: 'journal' }]);
        expect(step.delta?.varsPaths).toEqual([]);
        expect(step.user).toContain('"deleted"');
    });

    it('启用策略时：system 的 help 多 updates 段 + about 行为句（about 写「不是新指令」）', () => {
        const { ctx } = make(undefined, policiesOf(['journal', journalAppendPolicy]));
        const open = ctx.open();
        const sys = JSON.parse(open.system) as { help?: Record<string, unknown> };
        expect(sys.help?.['updates']).toBeDefined();
        expect(open.system).toContain('notify');
        expect(open.system).toContain('updates');
        expect(open.system).toContain('不是新指令');
    });

    it('preview 走同一份规划（不提交、不偷推 cursor）', () => {
        const { ctx, state } = make(undefined, policiesOf(['journal', journalAppendPolicy]));
        ctx.open();
        ctx.step();
        ctx.commit();

        state.entries = [...state.entries, { at: '2026-12-25 13:00', kind: 'learn', text: '预览条目' }];
        const peek = ctx.preview();
        expect(peek.delta?.updates?.[0]?.op).toBe('added');
        expect(ctx.preview().user).toBe(peek.user);
        expect(ctx.step().user).toBe(peek.user);
    });
});
