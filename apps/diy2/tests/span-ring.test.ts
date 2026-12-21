// span-ring.test.ts —— 内存级 span 存储（u10）的硬性质。
//
// 判据：
//   R1 **有界**：容量满了覆盖最旧的，`stats` 能说清「一共收了多少、丢了多少」
//   R2 **新的在前**：`recent()` 的顺序就是人看日志想要的顺序
//   R3 按 traceId 筛得准（界面按「这一轮」看时靠它）
//   R4 **大的单个属性被压小，小的原样留着**，且记下压了哪几个键
//      —— 这是踩出来的：`sanitizeData` 是「整块超预算就全丢」，于是带正文的 llm span
//      在内存里只剩 `{truncated: true}`，model / token / 耗时全没了
//   R5 `onEnd` **绝不抛** —— 抛出去会连累同一 provider 上其它 processor
//   R6 与落盘同一个形状（复用 `spanEntryOf`，不自己发明一套）

import { describe, expect, it } from 'vitest';

import { installTracing } from '../server/trace';
import { DEFAULT_CAPACITY, DEFAULT_MAX_ATTRS_BYTES, ringSpanProcessor, SpanRing } from '../server/span-ring';

/** 造一个足够像 `ReadableSpan` 的东西（`spanEntryOf` 要的四个字段都在**原型**上才有意义） */
function fakeSpan(options: {
    name?: string;
    traceId?: string;
    spanId?: string;
    attrs?: Record<string, unknown>;
    durationMs?: number;
}) {
    const traceId = options.traceId ?? 'a'.repeat(32);
    const spanId = options.spanId ?? 'b'.repeat(16);
    return {
        name: options.name ?? 'diy2.step',
        attributes: options.attrs ?? {},
        startTime: [1_700_000_000, 0] as [number, number],
        duration: [Math.floor((options.durationMs ?? 5) / 1000), ((options.durationMs ?? 5) % 1000) * 1_000_000],
        status: { code: 0 },
        spanContext: () => ({ traceId, spanId, traceFlags: 1 }),
        parentSpanContext: undefined,
    } as unknown as Parameters<SpanRing['push']>[0];
}

describe('R1/R2 有界 + 新的在前', () => {
    it('超容量覆盖最旧的，stats 说清收了 / 丢了多少', () => {
        const ring = new SpanRing({ maxAttrsBytes: DEFAULT_MAX_ATTRS_BYTES, capacity: 3 });
        for (let i = 0; i < 5; i += 1) ring.push(fakeSpan({ attrs: { 'diy2.step.number': i } }));
        const recent = ring.recent();
        expect(recent).toHaveLength(3);
        // 新的在前：5 条只留最后 3 条（序号 2/3/4，即 step 2/3/4）
        expect(recent.map((item) => item.attrs?.['diy2.step.number'])).toEqual([4, 3, 2]);
        expect(ring.stats()).toMatchObject({ capacity: 3, size: 3, received: 5, dropped: 2 });
    });

    it('limit 只回前 N 条', () => {
        const ring = new SpanRing({ maxAttrsBytes: DEFAULT_MAX_ATTRS_BYTES, capacity: 10 });
        for (let i = 0; i < 6; i += 1) ring.push(fakeSpan({ attrs: { 'diy2.step.number': i } }));
        expect(ring.recent(2)).toHaveLength(2);
        expect(ring.recent(2)[0]!.attrs?.['diy2.step.number']).toBe(5);
    });
});

describe('R3 按 traceId 筛', () => {
    it('只回指定 trace 的，且别的 trace 不占名额', () => {
        const ring = new SpanRing({ maxAttrsBytes: DEFAULT_MAX_ATTRS_BYTES, capacity: 10 });
        ring.push(fakeSpan({ traceId: 'a'.repeat(32), name: 'diy2.turn' }));
        ring.push(fakeSpan({ traceId: 'b'.repeat(32), name: 'diy2.step' }));
        ring.push(fakeSpan({ traceId: 'a'.repeat(32), name: 'diy2.llm.request' }));
        const mine = ring.recent(undefined, { traceId: 'a'.repeat(32) });
        expect(mine.map((item) => item.name)).toEqual(['diy2.llm.request', 'diy2.turn']);
    });
});

describe('R4 大的单个属性被压小、小的原样留着（踩出来的判据）', () => {
    it('正文被压成占位串，模型 / token / 状态都还在，且标出压了哪几个键', () => {
        const ring = new SpanRing({ capacity: 10, maxAttrsBytes: 2_000 });
        ring.push(
            fakeSpan({
                name: 'diy2.llm.request',
                attrs: {
                    // 小属性（关键）：一律不动
                    'gen_ai.request.model': 'deepseek/deepseek-v4.1-flash',
                    'gen_ai.usage.input_tokens': 17563,
                    'diy2.llm.ms': 20736,
                    // 大属性（正文）：该被压
                    'gen_ai.input.messages': 'x'.repeat(6_000),
                    'gen_ai.system_instructions': 'y'.repeat(4_000),
                },
            }),
        );
        const entry = ring.recent()[0]!;
        const attrs = entry.attrs as Record<string, unknown>;
        // 关键小属性一个都没丢（这是这条判据的全部意义）
        expect(attrs['gen_ai.request.model']).toBe('deepseek/deepseek-v4.1-flash');
        expect(attrs['gen_ai.usage.input_tokens']).toBe(17563);
        expect(attrs['diy2.llm.ms']).toBe(20736);
        // 大属性被压成占位串（不是整块 `{truncated: true}`）
        expect(String(attrs['gen_ai.input.messages'])).toContain('省略');
        // 压了哪几个键要留在里面 —— 「只知道有东西没了」不够
        expect(attrs['diy2.attrs.truncated']).toEqual(['gen_ai.input.messages', 'gen_ai.system_instructions']);
        expect(attrs['truncated']).toBeUndefined();
    });

    it('没超预算时一个属性都不动', () => {
        const ring = new SpanRing({ capacity: 10, maxAttrsBytes: 64 * 1024 });
        ring.push(fakeSpan({ attrs: { 'diy2.step.number': 1, 'diy2.model.key': 'x@y/z' } }));
        const attrs = ring.recent()[0]!.attrs as Record<string, unknown>;
        expect(attrs['diy2.step.number']).toBe(1);
        expect(attrs['diy2.attrs.truncated']).toBeUndefined();
    });
});

describe('R5 onEnd 绝不抛', () => {
    it('即使 push 内部炸了，processor 也把异常吞掉（不能连累别的 processor）', () => {
        const broken = {
            push: () => {
                throw new Error('boom');
            },
        } as unknown as SpanRing;
        const processor = ringSpanProcessor(broken);
        expect(() => processor.onEnd(fakeSpan({}) as never)).not.toThrow();
    });
});

describe('R7 不该进环的不占窗口（观测自己的读取动作不许污染观测）', () => {
    it('keep 拒掉的不进环，且算 filtered、不算 dropped', () => {
        // 真事：界面每 2 秒轮询，那些 RPC 自己也有 span —— 500 条的环几分钟就被灌满，
        // 把唯一想看的 turn / llm / tool 挤出去（用户 2026-12-09：「为啥挤出缓冲？我还在对话中呢？」）。
        const ring = new SpanRing({
            maxAttrsBytes: DEFAULT_MAX_ATTRS_BYTES,
            capacity: 3,
            keep: (span) => !span.name.startsWith('diy2.rpc'),
        });
        for (let i = 0; i < 10; i += 1) ring.push(fakeSpan({ name: 'diy2.rpc' }));
        expect(ring.recent()).toHaveLength(0);
        expect(ring.stats()).toMatchObject({ size: 0, received: 0, dropped: 0, filtered: 10 });
        // 会话相关的照样进
        ring.push(fakeSpan({ name: 'diy2.turn', attrs: { 'diy2.turn.id': 'turn-x' } }));
        expect(ring.recent().map((entry) => entry.name)).toEqual(['diy2.turn']);
        expect(ring.stats()).toMatchObject({ size: 1, received: 1, filtered: 10 });
    });

    it('实例装配时就把 diy2.rpc 挡在外面（不靠调用方记得传）', () => {
        // 钉的是 trace.ts 里那份装配参数：谁哪天不小心把 `keep` 删了，这条会红。
        const tracing = installTracing({
            home: '/tmp/does-not-exist-span-ring-test',
            launch: 'test',
            env: 'test',
            sampleAll: true,
            // 空环境变量 = 不开文件 / OTLP 出口，只要内存环
            envVars: {},
        });
        expect(tracing.enabled).toBe(true);
        tracing.recentSpans.push(fakeSpan({ name: 'diy2.rpc' }));
        tracing.recentSpans.push(fakeSpan({ name: 'diy2.turn', attrs: { 'diy2.turn.id': 'turn-y' } }));
        // `diy2.probe` 是装配自检的那一条（u81）：它不该被 keep 拦掉，所以也在环里
        expect(tracing.recentSpans.recent().map((entry) => entry.name)).toEqual(['diy2.turn', 'diy2.probe']);
        expect(tracing.recentSpans.stats().filtered).toBe(1);
    });
});

describe('R8 能订阅「新收了一条」（执行视图改推送的数据源）', () => {
    it('每收一条就回调一次，且给的就是进环的那一份（同形，不另序列化一遍）', () => {
        // 轮询的替代品：`app.ts` 拿它把 span 推进它所属房间的事件流。
        // 硬性质：回调里拿到的那条与 `recent()` 读到的**是同一份**，不是重新序列化的副本
        // （两处各做一遍，就迟早一份带正文、一份是占位符）。
        const ring = new SpanRing({ maxAttrsBytes: DEFAULT_MAX_ATTRS_BYTES, capacity: 10 });
        const seen: string[] = [];
        ring.setOnEntry((entry) => seen.push(`${entry.name}#${String(entry.seq)}`));
        ring.push(fakeSpan({ name: 'diy2.llm.request' }));
        ring.push(fakeSpan({ name: 'diy2.tool.bash' }));
        expect(seen).toEqual(['diy2.llm.request#1', 'diy2.tool.bash#2']);
        // `recent()` 是**新的在前**（判据 R2），回调则是发生顺序 —— 比之前倒一下
        expect(ring.recent().map((entry) => `${entry.name}#${String(entry.seq)}`)).toEqual([...seen].reverse());
    });

    it('被 keep 拦下的不回调（没人看的 rpc 不该上房间流）', () => {
        const ring = new SpanRing({
            capacity: DEFAULT_CAPACITY,
            maxAttrsBytes: DEFAULT_MAX_ATTRS_BYTES,
            keep: (span) => !span.name.startsWith('diy2.rpc'),
        });
        const seen: string[] = [];
        ring.setOnEntry((entry) => seen.push(entry.name));
        ring.push(fakeSpan({ name: 'diy2.rpc' }));
        ring.push(fakeSpan({ name: 'diy2.turn' }));
        expect(seen).toEqual(['diy2.turn']);
    });

    it('退订后不再回调；订阅方抛异常不连累观测（这里是 span 结束的同步路径）', () => {
        const ring = new SpanRing({ capacity: DEFAULT_CAPACITY, maxAttrsBytes: DEFAULT_MAX_ATTRS_BYTES });
        ring.push(fakeSpan({ name: 'diy2.turn' }));
        let calls = 0;
        const off = ring.setOnEntry(() => {
            calls += 1;
            throw new Error('订阅方炸了');
        });
        expect(() => ring.push(fakeSpan({ name: 'diy2.step' }))).not.toThrow();
        expect(calls).toBe(1);
        off();
        ring.push(fakeSpan({ name: 'diy2.step' }));
        expect(calls).toBe(1);
        // 环本身照样收到了（订阅方的事不归观测管）
        expect(ring.stats().received).toBe(3);
    });
});

describe('R6 与落盘同一个形状', () => {
    it('entry 有 trace 三件套 + 名字 + 时长 + 状态（`spanEntryOf` 的产物）', () => {
        const ring = new SpanRing({ capacity: DEFAULT_CAPACITY, maxAttrsBytes: DEFAULT_MAX_ATTRS_BYTES });
        ring.push(fakeSpan({ name: 'diy2.tool.bash', durationMs: 13 }));
        const entry = ring.recent()[0]!;
        expect(entry.name).toBe('diy2.tool.bash');
        expect(entry.trace_id).toMatch(/^[0-9a-f]{32}$/);
        expect(entry.span_id).toBeDefined();
        expect(entry.duration_ms).toBe(13);
        expect(entry.status).toBe('unset');
        expect(typeof entry.seq).toBe('number');
    });
});
