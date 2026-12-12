// trace.test.ts —— 装配层「开不开 / 怎么开」的裁决（不碰全局单例，纯函数可测）
//
// 为什么只测这两个纯函数：真装 TracerProvider 是进程级单例（一个进程只能装一次），
// 在测试里装了会污染同进程其它用例；而「装完之后 span 长什么样」由 OTel SDK 自己保证。

import { ROOT_CONTEXT, trace } from '@opentelemetry/api';
import { describe, expect, it } from 'vitest';

import { samplerOf, tracingPlanOf } from '../server/trace';

describe('tracingPlanOf', () => {
    it('什么都不设 ⇒ 自包含：开，只落本地文件，不推 OTLP', () => {
        expect(tracingPlanOf({})).toMatchObject({ enabled: true, file: true, endpoint: undefined, console: false });
    });

    it('有 endpoint ⇒ 本地文件 + OTLP 两条出口', () => {
        const plan = tracingPlanOf({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:4318' });
        expect(plan).toMatchObject({ enabled: true, file: true, endpoint: 'http://127.0.0.1:4318', console: false });
    });

    it('DIY2_TRACES=0 全关（排查"是不是埋点拖慢"的开关）', () => {
        const plan = tracingPlanOf({
            OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:4318',
            DIY2_TRACES: '0',
        });
        expect(plan).toMatchObject({ enabled: false, file: false, endpoint: undefined });
    });

    it('DIY2_TRACES=1 ⇒ 文件之外再打到终端（只验埋点）', () => {
        expect(tracingPlanOf({ DIY2_TRACES: '1' })).toMatchObject({ enabled: true, file: true, console: true });
    });

    it('采样率覆盖只认 0~1（坏值当没给，不抛错）', () => {
        expect(tracingPlanOf({ OTEL_EXPORTER_OTLP_ENDPOINT: 'x', OTEL_TRACES_SAMPLER_ARG: '0.25' }).sampleRate).toBe(0.25);
        expect(tracingPlanOf({ OTEL_EXPORTER_OTLP_ENDPOINT: 'x', OTEL_TRACES_SAMPLER_ARG: '2' }).sampleRate).toBe(0.1);
        expect(tracingPlanOf({ OTEL_EXPORTER_OTLP_ENDPOINT: 'x', OTEL_TRACES_SAMPLER_ARG: 'abc' }).sampleRate).toBe(0.1);
    });

    it('生产缺省 10%，非生产也是 10%（由 samplerOf 决定全采与否）', () => {
        expect(tracingPlanOf({ OTEL_EXPORTER_OTLP_ENDPOINT: 'x' }).sampleRate).toBe(0.1);
    });
});

describe('samplerOf', () => {
    it('非生产 ⇒ 全采（decision 2 = RECORD_AND_SAMPLED）', () => {
        const sampler = samplerOf({ env: 'development', sampleRate: 0.1 });
        const result = sampler.shouldSample(ROOT_CONTEXT, '0af7651916cd43dd8448eb211c80319c', 'diy2.turn', 0, {}, []);
        expect(result.decision).toBe(2);
    });

    it('生产 + 比例 1 ⇒ 也全采', () => {
        const sampler = samplerOf({ env: 'production', sampleRate: 1 });
        const result = sampler.shouldSample(ROOT_CONTEXT, '0af7651916cd43dd8448eb211c80319c', 'diy2.turn', 0, {}, []);
        expect(result.decision).toBe(2);
    });

    it('生产 + 比例 0 ⇒ 高频根（rpc）不采，但**每一轮的根永远采**（u81）', () => {
        const sampler = samplerOf({ env: 'production', sampleRate: 0 });
        const traceId = '0af7651916cd43dd8448eb211c80319c';
        // rpc：比例 0 ⇒ 一条都不要（它们只回答「哪个 RPC 慢」）
        expect(sampler.shouldSample(ROOT_CONTEXT, traceId, 'diy2.rpc', 0, {}, []).decision).toBe(0);
        // turn / probe：永远要 —— 比例 0 也照采。采样抽的是花销，不是「这一轮存不存在」
        expect(sampler.shouldSample(ROOT_CONTEXT, traceId, 'diy2.turn', 0, {}, []).decision).toBe(2);
        expect(sampler.shouldSample(ROOT_CONTEXT, traceId, 'diy2.probe', 0, {}, []).decision).toBe(2);
    });

    it('生产 10% ⇒ turn 全采、rpc 按比例（同一批 traceId 里只剩一成左右）', () => {
        const sampler = samplerOf({ env: 'production', sampleRate: 0.1 });
        // 均匀分布的 id（递增小整数会在「按 id 判比例」的判据上全部命中 —— 实测踩到）
        let state = 0x9e3779b9;
        const ids = Array.from({ length: 200 }, () => {
            let id = '';
            for (let i = 0; i < 4; i += 1) {
                state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
                id += state.toString(16).padStart(8, '0');
            }
            return id;
        });
        const turnHits = ids.filter(
            (id) => sampler.shouldSample(ROOT_CONTEXT, id, 'diy2.turn', 0, {}, []).decision === 2,
        );
        const rpcHits = ids.filter(
            (id) => sampler.shouldSample(ROOT_CONTEXT, id, 'diy2.rpc', 0, {}, []).decision === 2,
        );
        expect(turnHits.length).toBe(ids.length);
        // 比例是判据不是精确值：200 条里落在 10% 附近即可（宽区间，只防「全采 / 全不采」）
        expect(rpcHits.length).toBeGreaterThan(4);
        expect(rpcHits.length).toBeLessThan(60);
    });

    it('子 span 跟父走（ParentBasedSampler）：父没采的 trace 里，子 span 也不会被单独采', () => {
        const sampler = samplerOf({ env: 'production', sampleRate: 0 });
        // 构造一个「父 span 未采样」的上下文：用 NOT_SAMPLED 的远端 parent
        const notSampled = trace.setSpanContext(ROOT_CONTEXT, {
            traceId: '0af7651916cd43dd8448eb211c80319c',
            spanId: 'b7ad6b7169203331',
            traceFlags: 0,
            isRemote: true,
        });
        const result = sampler.shouldSample(notSampled, '0af7651916cd43dd8448eb211c80319c', 'diy2.llm.request', 0, {}, []);
        expect(result.decision).toBe(0);
    });
});
