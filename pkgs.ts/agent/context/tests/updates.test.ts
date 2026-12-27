import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { createContextSession } from '../src/session';
import { DEFAULT_PRESENTATION_STRATEGY } from '../src/presentation';
import { diffValues, unifiedDiffLines, deepEqual, type UpdateChange } from '../src/updates';
import { mechanismHelp } from '../src/envelope';

/** 最小契约：journal（entries 数组）+ task + longText 长文本单元 */
const schema = z.object({
    journal: z
        .object({ entries: z.array(z.object({ at: z.string(), kind: z.string(), text: z.string() })) })
        .optional(),
    task: z.object({ state: z.string(), module: z.string().optional() }),
    doc: z.string().optional(),
});

interface State {
    entries: Array<{ at: string; kind: string; text: string }>;
    state: string;
    module?: string;
    doc?: string;
}

function make(initial?: State) {
    const state: State = initial ?? {
        entries: [{ at: '2026-12-25 10:00', kind: 'progress', text: '第一条' }],
        state: 'open',
    };
    const providers = [
        { key: 'journal', provide: () => (state.entries.length === 0 ? undefined : { entries: state.entries }) },
        { key: 'task', provide: () => ({ state: state.state, ...(state.module === undefined ? {} : { module: state.module }) }) },
        ...(state.doc === undefined ? [] : [{ key: 'doc', provide: () => state.doc }]),
    ];
    const ctx = createContextSession({
        presentation: DEFAULT_PRESENTATION_STRATEGY,
        providers,
        schema,
    });
    return { state, ctx };
}

describe('updates 段（u37：context 通用 deep diff）', () => {
    it('无变化：不发消息（空串、空 updates）', () => {
        const { ctx } = make();
        ctx.open();
        const step = ctx.step();
        expect(step.user).toBe('');
        expect(step.delta?.updates).toEqual({});
        expect(step.delta?.paths).toEqual([]);
    });

    it('字段变化 → 按单元分组、path 相对单元根、set 新值；不再有 vars 段', () => {
        const { ctx, state } = make();
        ctx.open();
        ctx.step();
        ctx.commit();

        state.state = 'closed';
        const step = ctx.step();
        expect(step.delta?.paths).toEqual(['task']);
        expect(step.delta?.updates).toEqual({
            task: { changes: [{ path: ['vars', 'state'], set: 'closed' }] },
        });
        expect(JSON.parse(step.user)).toEqual(step.delta?.updates ? { updates: step.delta.updates } : {});
        expect(step.user).not.toContain('"vars":');
        expect(step.user).not.toContain('open');
    });

    it('journal 纯追加：只发新增条目（数组按下标下钻，不重投旧条目）', () => {
        const { ctx, state } = make();
        ctx.open();
        ctx.step();
        ctx.commit();

        const entry = { at: '2026-12-25 11:00', kind: 'decision', text: '新结论' };
        state.entries = [...state.entries, entry];
        const step = ctx.step();
        expect(step.delta?.updates).toEqual({
            journal: { changes: [{ path: ['vars', 'entries', 1], set: entry }] },
        });
        expect(step.user).not.toContain('第一条');
        expect(step.user).toContain('新结论');
        ctx.commit();
    });

    it('数组缩短 / 对象字段消失 → delete:true', () => {
        const { ctx, state } = make();
        state.module = '模块一';
        ctx.open();
        ctx.step();
        ctx.commit();

        delete state.module;
        state.entries = [state.entries[0]!];
        const step = ctx.step();
        expect(step.delta?.updates.task).toEqual({ changes: [{ path: ['vars', 'module'], delete: true }] });
        ctx.commit();
    });

    it('顶层单元整体消失 → 该单元 changes path=[] delete', () => {
        const { ctx, state } = make();
        state.module = 'x';
        ctx.open();
        ctx.step();
        ctx.commit();
        // journal 消失（entries=[] → provider 返回 undefined）
        state.entries = [];
        const step = ctx.step();
        // 值缺席但 schema 派生着该节的 help ⇒ 节点还在（只剩 help），所以删的是它的 vars 子键
        expect(step.delta?.updates.journal).toEqual({ changes: [{ path: ['vars'], delete: true }] });
        expect(step.delta?.paths).toContain('journal');
    });

    it('信号层：命中的 cause 挂到该单元组上（去重）；净零信号不产生组/cause；唤醒标记透传', () => {
        const { ctx, state } = make();
        ctx.open();
        ctx.step();
        ctx.commit();

        state.state = 'closed';
        ctx.signal({ path: 'task.state', cause: '任务被关闭' });
        ctx.signal({ path: 'task', cause: '任务被关闭' });
        ctx.signal({ path: 'task', cause: '用户手动改的' });
        ctx.signal({ path: 'journal', cause: '净零不该出现' });
        ctx.signal({ path: 'task', cause: '要唤醒', wake: true });
        const step = ctx.step();
        expect(step.delta?.updates.task).toEqual({
            causes: ['任务被关闭', '用户手动改的', '要唤醒'],
            changes: [{ path: ['vars', 'state'], set: 'closed' }],
        });
        expect(step.delta?.updates.journal).toBeUndefined();
        expect(step.delta?.signals.some((s) => s.wake === true)).toBe(true);
    });

    it('长文本小改 → udiff 行数组（含 @@ 头与 空格/-/+ 行）', () => {
        const prev = Array.from({ length: 20 }, (_, i) => `第 ${i + 1} 行：这是一行足够长的正文内容，用来触发行级 diff 判断。`).join(
            '\n',
        );
        const next = prev.replace('第 10 行：这是一行足够长的正文内容，用来触发行级 diff 判断。', '第 10 行：改过的新内容。');
        const changes: UpdateChange[] = [];
        diffValues(prev, next, [' content'], changes);
        expect(changes).toHaveLength(1);
        const change = changes[0]!;
        expect(change.path).toEqual([' content']);
        expect(Array.isArray(change.udiff)).toBe(true);
        const lines = change.udiff as string[];
        expect(lines[0]).toMatch(/^@@ -\d+,\d+ \+\d+,\d+ @@$/);
        expect(lines.some((l) => l.startsWith('-'))).toBe(true);
        expect(lines.some((l) => l.startsWith('+'))).toBe(true);
        expect(lines.some((l) => l.startsWith(' '))).toBe(true);
        expect(change.set).toBeUndefined();
        // 短串 / 单行 → 不走 udiff
        expect(unifiedDiffLines('a', 'b')).toBeNull();
    });

    it('deepEqual / diffValues：嵌套对象 + 数组元素', () => {
        expect(deepEqual({ a: [1, { b: 'x' }] }, { a: [1, { b: 'x' }] })).toBe(true);
        expect(deepEqual({ a: 1 }, { a: 1, b: 2 })).toBe(false);
        const out: UpdateChange[] = [];
        diffValues({ a: 1, b: [1, 2] }, { a: 2, b: [1, 2, 3] }, [], out);
        expect(out).toEqual([
            { path: ['a'], set: 2 },
            { path: ['b', 2], set: 3 },
        ]);
    });

    it('变量化静态段（sections）：变化走 updates（组名 = 段名），system 不变', () => {
        let conventions = '约定 v1';
        const state: State = { entries: [{ at: 't', kind: 'progress', text: 'x' }], state: 'open' };
        const ctx = createContextSession({
            presentation: DEFAULT_PRESENTATION_STRATEGY,
            providers: [
                { key: 'task', provide: () => ({ state: state.state }) },
                { key: 'conventions', provide: () => conventions },
            ],
            schema: z.object({ task: z.object({ state: z.string() }), conventions: z.string() }),
        });
        const open = ctx.open();
        expect(open.system).toContain('约定 v1');
        ctx.step();
        ctx.commit();

        conventions = '约定 v2（改过）';
        const step = ctx.step();
        expect(step.delta?.updates.conventions).toEqual({
            changes: [{ path: ['vars'], set: '约定 v2（改过）' }],
        });
        expect(step.delta?.paths).toContain('conventions');
        expect(ctx.system).toBe(open.system);
    });

    it('help 变量化：重启后 help 变了不换段（复用旧 system），help 变化走 updates.help', () => {
        const state: State = { entries: [{ at: 't', kind: 'progress', text: 'x' }], state: 'open' };
        const makeCtx = (helpText: string, overrides: Record<string, unknown> = {}) =>
            createContextSession({
                presentation: DEFAULT_PRESENTATION_STRATEGY,
                providers: [{ key: 'task', provide: () => ({ state: state.state }) }],
                schema: z.object({ task: z.object({ state: z.string().describe(helpText) }) }),
                ...overrides,
            });
        const first = makeCtx('任务状态：open / closed');
        const opened = first.open();
        const snap = first.step().snapshot;
        first.commit();

        const second = makeCtx('任务状态：open / closed / 已验收（改过说明）', {
            initialSnapshot: snap,
            initialSystem: opened.system,
            initialPresentation: DEFAULT_PRESENTATION_STRATEGY,
            initialHelpSig: opened.helpSig,
        });
        const reopened = second.open();
        expect(reopened.system).toBe(opened.system); // 不因 help 变换段
        const step = second.step();
        expect(step.delta?.updates.task?.changes.some((c) => c.path[0] === 'help')).toBe(true);
        expect(step.user).toContain('改过说明');
        expect(step.delta?.paths).toContain('task');
    });

    it('preview 走同一份规划（不提交、不偷推 cursor）', () => {
        const { ctx, state } = make();
        ctx.open();
        ctx.step();
        ctx.commit();

        state.state = 'closed';
        ctx.signal({ path: 'task', cause: '预览原因' });
        const peek = ctx.preview();
        expect(peek.delta?.updates.task?.causes).toEqual(['预览原因']);
        expect(ctx.preview().user).toBe(peek.user);
        expect(ctx.step().user).toBe(peek.user);
    });

    it('机制 help 也走 provider（context）：信封形状 + updates 写法（单元分组 / set/delete/udiff / 行前缀）', () => {
        const ctx = createContextSession({
            presentation: DEFAULT_PRESENTATION_STRATEGY,
            providers: [
                { key: 'task', provide: () => ({ state: 'open' }) },
                { key: 'context', help: mechanismHelp(), provide: () => undefined },
            ],
            schema: z.object({ task: z.object({ state: z.string() }), context: z.string().optional() }),
        });
        const open = ctx.open();
        const sys = JSON.parse(open.system) as { context?: { help?: Record<string, unknown>; vars?: unknown } };
        expect(sys.context?.help?.['updates']).toBeDefined();
        expect(sys.context?.vars).toBeUndefined(); // 没有情境说明 → 不出 vars 键
        expect(open.system).toContain('不是新指令');
        expect(open.system).toContain('causes');
        expect(open.system).toContain('udiff');
        expect(open.system).toContain('update');
    });
});
