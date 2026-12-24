// trace.test.ts —— 装配层「开不开 / 怎么开」的裁决（不碰全局单例，纯函数可测）
//
// 为什么只测这个纯函数：真装 TracerProvider 是进程级单例（一个进程只能装一次），
// 在测试里装了会污染同进程其它用例；而「装完之后 span 长什么样」由 OTel SDK 自己保证，
// 本地全采 / 外送抽稀的行为由 trace-export.test.ts 端到端钉住。

import { describe, expect, it } from 'vitest';

import { tracingPlanOf } from '../src/trace';

describe('tracingPlanOf', () => {
    it('什么都不设 ⇒ 自包含：开，只落本地文件，不推 OTLP', () => {
        expect(tracingPlanOf({})).toMatchObject({ enabled: true, file: true, endpoint: undefined, console: false });
    });

    it('有 endpoint ⇒ 本地文件 + OTLP 两条出口', () => {
        const plan = tracingPlanOf({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:4318' });
        expect(plan).toMatchObject({ enabled: true, file: true, endpoint: 'http://127.0.0.1:4318/v1/traces', console: false });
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

    it('外送缺省 10%（本地文件出口不抽稀 —— provider 侧恒 AlwaysOn，见 trace.ts 文件头）', () => {
        expect(tracingPlanOf({ OTEL_EXPORTER_OTLP_ENDPOINT: 'x' }).sampleRate).toBe(0.1);
    });
});
