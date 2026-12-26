import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { createContextSession } from '../src/session';
import { DEFAULT_PRESENTATION_STRATEGY } from '../src/presentation';
import { assertWireContinuity, volatileHits, type WireStep } from '../src/testing/wire';

/** 最小契约：两个原子单元（task.state / task.title / self） */
const schema = z.object({
    task: z.object({ state: z.string(), title: z.string() }),
    self: z.object({ tokens: z.number() }),
});

function make(initial?: { state: string; title: string; tokens: number }) {
    const values = initial ?? { state: 'open', title: '任务正文', tokens: 1 };
    const state = { task: { state: values.state, title: values.title }, self: { tokens: values.tokens } };
    const providers = [
        { key: 'task', provide: () => ({ ...state.task }) },
        { key: 'self', provide: () => ({ ...state.self }) },
    ];
    return { state, ctx: createContextSession({ presentation: DEFAULT_PRESENTATION_STRATEGY, providers, schema }) };
}

/** 模拟「宿主真正发出去的请求」：system + 已追加的消息 */
function wireOf(system: string, messages: readonly unknown[] = []): WireStep {
    return { system, messages: [{ role: 'system', content: system }, ...messages] };
}

describe('createContextSession：段内 system 逐字不变，变化只走 user 增量', () => {
    it('首轮 open 后，什么都没变 ⇒ step 不产消息（空串）', () => {
        const { ctx } = make();
        const open = ctx.open();
        const sys = JSON.parse(open.system) as { help?: unknown; vars?: unknown };
        expect(sys.vars).toBeDefined();
        expect(sys.help).toBeDefined();

        const step = ctx.step();
        expect(step.user).toBe('');
        expect(step.delta?.paths).toEqual([]);
        ctx.commit();
        expect(ctx.system).toBe(open.system);
    });

    it('preview() 不推进 cursor、不设 pending：预估与实际下一步一致', () => {
        const { ctx, state } = make();
        const open = ctx.open();
        ctx.step();
        ctx.commit();

        state.task.state = 'closed';
        const peeked = ctx.preview();
        expect(peeked.delta?.paths).toEqual(['task.state']);
        expect(peeked.user).toContain('closed');
        // 再 preview 一次仍是同一份；真正的 step 也还是同一份（cursor 没被偷推）
        expect(ctx.preview().user).toBe(peeked.user);
        expect(ctx.step().user).toBe(peeked.user);
        expect(ctx.system).toBe(open.system);
    });

    it('★ 改一个任务字段：system 不动，增量只含该单元（不重发正文）', () => {
        const { ctx, state } = make();
        const open = ctx.open();
        ctx.step();
        ctx.commit();

        state.task.state = 'closed';
        const step = ctx.step();
        expect(step.delta?.paths).toEqual(['task.state']);
        expect(step.user).toContain('closed');
        expect(step.user).not.toContain('任务正文');
        expect(ctx.system).toBe(open.system);
        ctx.commit();

        // 字节连续性：上一步的消息是这一步的前缀，且只追加了一条
        const prev = wireOf(open.system);
        const next = wireOf(open.system, [{ role: 'user', content: step.user }]);
        expect(() => assertWireContinuity(prev, next)).not.toThrow();
    });

    it('★ 高频 self 变化：只走增量，system 不许出现用量字段', () => {
        const { ctx, state } = make();
        const open = ctx.open();
        expect(volatileHits(open.system)).toEqual([]);
        ctx.step();
        ctx.commit();

        state.self.tokens = 999;
        const step = ctx.step();
        expect(step.delta?.paths).toEqual(['self']);
        expect(step.user).toContain('999');
        expect(step.user).not.toContain('task');
        expect(ctx.system).toBe(open.system);
    });

    it('reset 后 open 重建 system（换段的入口：压缩 / help 变 / 不可控变更都走它）', () => {
        const { ctx, state } = make();
        const first = ctx.open();
        state.task.title = '新正文';
        ctx.reset();
        const second = ctx.open();
        expect(second.system).not.toBe(first.system);
        expect(second.system).toContain('新正文');
    });

    it('initialSnapshot：重启后第一轮就能算出「离开期间变了什么」', () => {
        const { ctx, state } = make();
        ctx.open();
        const snap = ctx.step().snapshot;
        state.task.state = 'closed';

        // 新进程：只有快照，没有 system；第一个 step 以快照为基准
        const resumed = createContextSession({
            presentation: DEFAULT_PRESENTATION_STRATEGY,
            providers: [
                { key: 'task', provide: () => ({ ...state.task }) },
                { key: 'self', provide: () => ({ tokens: 1 }) },
            ],
            schema,
            initialSnapshot: snap,
        });
        expect(resumed.system).toBe('');
        const step = resumed.step();
        expect(step.delta?.paths).toEqual(['task.state']);
    });

    it('★ initialSystem：重启同段逐字沿用旧 system，离开期间变化走 user 增量', () => {
        const { ctx, state } = make();
        const opened = ctx.open();
        const snap = ctx.step().snapshot;
        ctx.commit();

        state.task.title = '重启期间改的正文';
        const resumed = createContextSession({
            presentation: DEFAULT_PRESENTATION_STRATEGY,
            providers: [
                { key: 'task', provide: () => ({ ...state.task }) },
                { key: 'self', provide: () => ({ tokens: 1 }) },
            ],
            schema,
            initialSnapshot: snap,
            initialSystem: opened.system,
            initialPresentation: DEFAULT_PRESENTATION_STRATEGY,
            initialHelpSig: opened.helpSig,
        });
        expect(resumed.open().system).toBe(opened.system);
        const step = resumed.step();
        expect(step.user).toContain('重启期间改的正文');
        expect(resumed.system).toBe(opened.system);
    });

    it('help 段变了（u37）：help 已变量化 → 复用旧 system，不换段；变化走 updates.help', () => {
        const { ctx, state } = make();
        const opened = ctx.open();
        const snap = ctx.step().snapshot;
        const changedSchema = z.object({
            task: z.object({ state: z.string().describe('状态（改过说明）'), title: z.string() }),
            self: z.object({ tokens: z.number() }),
        });
        const resumed = createContextSession({
            presentation: DEFAULT_PRESENTATION_STRATEGY,
            providers: [
                { key: 'task', provide: () => ({ ...state.task }) },
                { key: 'self', provide: () => ({ tokens: 1 }) },
            ],
            schema: changedSchema,
            initialSnapshot: snap,
            initialSystem: opened.system,
            initialPresentation: DEFAULT_PRESENTATION_STRATEGY,
            initialHelpSig: opened.helpSig,
        });
        const reopened = resumed.open();
        expect(reopened.system).toBe(opened.system);
        const step = resumed.step();
        expect(step.delta?.updates.help).toBeDefined();
        expect(step.user).toContain('状态（改过说明）');
    });
});

describe('信封 help 段：结构说明不空壳（2026-12-09 ##74）', () => {
    /** 带字段说明的契约：help 的断言要看 desc，不能只看键名 */
    const described = z.object({
        task: z
            .object({
                state: z.string().describe('任务状态：open / done'),
                title: z.string().describe('任务正文（frontmatter 之后的部分）'),
            })
            .describe('当前任务'),
        self: z.object({ tokens: z.number().describe('上一步的 token 数') }).describe('自量'),
        // provider 名单里**没有**这一节：写成契约也不该出现在 help 里（对模型说谎）
        facts: z
            .object({ claim: z.string().describe('事实库的 claim') })
            .optional()
            .describe('事实库'),
    });

    const providersOf = (state: { state: string; title: string }) => [
        { key: 'task', provide: () => ({ ...state }) },
        { key: 'self', provide: () => ({ tokens: 1 }) },
    ];

    it('provider 没声明 help ⇒ 按 schema 补出字段说明（不再只剩一句 vars.desc）', () => {
        const ctx = createContextSession({
            presentation: DEFAULT_PRESENTATION_STRATEGY,
            providers: providersOf({ state: 'open', title: '正文' }),
            schema: described,
        });
        const { system } = ctx.open();
        const help = JSON.stringify((JSON.parse(system) as { help: unknown }).help);
        expect(help).toContain('任务状态：open / done');
        expect(help).toContain('任务正文（frontmatter 之后的部分）');
        expect(help).toContain('上一步的 token 数');
    });

    it('只补本宿主真有的 provider：契约里有一节、provider 名单没有 ⇒ help 里也不该有', () => {
        const ctx = createContextSession({
            presentation: DEFAULT_PRESENTATION_STRATEGY,
            providers: providersOf({ state: 'open', title: '正文' }),
            schema: described,
        });
        const help = ctx.open().system;
        expect(help).not.toContain('事实库的 claim');
    });

    it('声明优先：provider 自己给的 help 不被 zod 覆盖', () => {
        const ctx = createContextSession({
            presentation: DEFAULT_PRESENTATION_STRATEGY,
            providers: [
                {
                    key: 'task',
                    help: { desc: '我自己写的说明', type: 'object' },
                    provide: () => ({ state: 'open', title: '正文' }),
                },
                // schema 里有 self，缺它会 parse 失败（契约校验不是可选项）
                { key: 'self', provide: () => ({ tokens: 1 }) },
            ],
            schema: described,
        });
        const help = ctx.open().system;
        expect(help).toContain('我自己写的说明');
        expect(help).not.toContain('任务状态：open / done');
    });

    it('★ help 是段首快照的一部分：vars 怎么变都不许重算它（换一次 = 缓存全废）', () => {
        const values = { state: 'open', title: '正文', tokens: 1 };
        const ctx = createContextSession({
            presentation: DEFAULT_PRESENTATION_STRATEGY,
            providers: [
                { key: 'task', provide: () => ({ state: values.state, title: values.title }) },
                { key: 'self', provide: () => ({ tokens: values.tokens }) },
            ],
            schema: described,
        });
        const opened = ctx.open();
        const helpOf = (text: string): string => JSON.stringify((JSON.parse(text) as { help: unknown }).help);

        ctx.step();
        ctx.commit();
        // 三个单元挨个改一遍（含最高频的 self）
        values.state = 'closed';
        values.title = '新正文';
        values.tokens = 999;
        const step = ctx.step();
        expect(step.user).not.toBe('');
        expect(ctx.system).toBe(opened.system);
        expect(helpOf(ctx.system)).toBe(helpOf(opened.system));
    });
});

describe('help 段：system 静态段的字段说明（context / tools / conventions）', () => {
    it('help 由 zod 派生、各键自己有一条 desc', () => {
        const providers = [
            { key: 'task', provide: () => ({ state: 'open', title: 'b' }) },
            { key: 'self', provide: () => ({ tokens: 1 }) },
        ];
        const system = createContextSession({ presentation: DEFAULT_PRESENTATION_STRATEGY, providers, schema }).open()
            .system;
        const help = (JSON.parse(system) as { help: Record<string, unknown> }).help;
        for (const key of ['context', 'tools', 'conventions']) {
            expect(help).toHaveProperty(key);
        }
    });
});
