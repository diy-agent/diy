// trace.test.ts —— 装配层「开不开 / 怎么开」的裁决（不碰全局单例，纯函数可测）
//
// 为什么只测这两个纯函数：真装 TracerProvider 是进程级单例（一个进程只能装一次），
// 在测试里装了会污染同进程其它用例；而「装完之后 span 长什么样」由 OTel SDK 自己保证。

import { ROOT_CONTEXT } from '@opentelemetry/api';
import { describe, expect, it } from 'vitest';

import { samplerOf, tracingPlanOf } from '../server/trace';

describe('tracingPlanOf', () => {
    it('没 endpoint 也没 DIY2_TRACES ⇒ 不装（与改造前一模一样）', () => {
        expect(tracingPlanOf({})).toMatchObject({ enabled: false, console: false });
    });

    it('有 endpoint ⇒ 开，走 OTLP（不是 console）', () => {
        const plan = tracingPlanOf({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:4318' });
        expect(plan).toMatchObject({ enabled: true, endpoint: 'http://127.0.0.1:4318', console: false });
    });

    it('DIY2_TRACES=0 压过 endpoint（排查"是不是埋点拖慢"的开关）', () => {
        const plan = tracingPlanOf({
            OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:4318',
            DIY2_TRACES: '0',
        });
        expect(plan.enabled).toBe(false);
    });

    it('DIY2_TRACES=1 且没 endpoint ⇒ 打到终端（只验埋点）', () => {
        expect(tracingPlanOf({ DIY2_TRACES: '1' })).toMatchObject({ enabled: true, console: true });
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

    it('生产 + 比例 0 ⇒ 不采样，但仍记录（日志要 trace_id）', () => {
        const sampler = samplerOf({ env: 'production', sampleRate: 0 });
        const result = sampler.shouldSample(ROOT_CONTEXT, '0af7651916cd43dd8448eb211c80319c', 'diy2.turn', 0, {}, []);
        // AlwaysRecordSampler 把 NOT_RECORD(0) 升级成 RECORD(1)：不进导出队列、但 span 存在
        expect(result.decision).toBe(1);
    });
});
