// dev-chaos.test.ts —— dev 故障注入的三条纪律（2026-12-06）。
//
// 这个文件测的是**注入器本身**，不是重试逻辑（那条在 entity-runtime 的
// retry-policy / chaos-integration 里）。锁四件事：
//   1. 不开注入时 `decorate` **原样返回同一个 fetch**（产品路径为零代价、零行为变化）；
//   2. 开了之后真的会坏（回 500 / 抛 EPIPE），并且命中计数涨上来 —— 那是「生效了吗」的证据；
//   3. 换剧本 / 关掉之后计数复位、不再注入（否则「开了忘了关」会一直坏）；
//   4. 认不出的剧本行被拒且不影响其余行（命令行配错不该让实例起不来）。

import { describe, expect, it } from 'vitest';

import { CHAOS_PRESETS, createDevChaos } from '../server/dev-chaos';

/** 一个永远成功的最小假上游（不含 SSE，本文件只关心「有没有被拦住」） */
function okFetch(): { fetch: typeof globalThis.fetch; calls: () => number } {
    let calls = 0;
    const impl = (async () => {
        calls += 1;
        return new Response('ok', { status: 200, headers: { 'content-type': 'text/plain' } });
    }) as unknown as typeof globalThis.fetch;
    return { fetch: impl, calls: () => calls };
}

describe('注入器', () => {
    it('没开注入时把原 fetch 原样返回（不包一层）', () => {
        const chaos = createDevChaos();
        const upstream = okFetch();
        expect(chaos.decorate(upstream.fetch)).toBe(upstream.fetch);
        expect(chaos.state()).toMatchObject({ enabled: false, hits: 0 });
    });

    it('开了之后真的会坏，并且命中计数涨上来（「生效了吗」的唯一证据）', async () => {
        const chaos = createDevChaos();
        chaos.apply(['status=500']);
        const upstream = okFetch();
        const fetch = chaos.decorate(upstream.fetch);

        const response = await fetch('https://gw.test/v1/chat/completions');
        expect(response.status).toBe(500);
        // 上游一次都没被调到：故障在**到达上游之前**就造了
        expect(upstream.calls()).toBe(0);
        expect(chaos.state()).toMatchObject({ enabled: true, hits: 1 });
        expect(chaos.state().last?.path).toBe('/v1/chat/completions');
    });

    it('epipe 抛的是带 code 的网络错（`isTransportFailure` 认的就是它）', async () => {
        const chaos = createDevChaos();
        chaos.apply(['epipe']);
        const fetch = chaos.decorate(okFetch().fetch);

        await expect(fetch('https://gw.test/v1/chat/completions')).rejects.toThrow(/EPIPE/);
    });

    it('换剧本会重置命中计数（新剧本的 maxHits 不该带着旧计数继续算）', async () => {
        const chaos = createDevChaos();
        chaos.apply(['status=500']);
        const fetch = chaos.decorate(okFetch().fetch);
        await fetch('https://gw.test/v1/chat/completions');
        expect(chaos.state().hits).toBe(1);

        chaos.apply(['status=429']);
        expect(chaos.state()).toMatchObject({ enabled: true, hits: 0 });
        expect(chaos.state().cites).toEqual(['status=429']);
    });

    it('关掉之后不再注入（「开了忘了关」是这类工具最常见的人为事故）', async () => {
        const chaos = createDevChaos();
        chaos.apply(['status=500']);
        const upstream = okFetch();
        // 注意：装饰器是按「当时有没有剧本」决定的，所以关掉之后要重新 decorate 一次
        // （真实路径上房间是惰性装配的，下次跑 turn 会重新取 —— 见 app.ts 的 decorateFetch 注释）
        chaos.off();
        expect(chaos.decorate(upstream.fetch)).toBe(upstream.fetch);
        expect(chaos.state()).toMatchObject({ enabled: false, hits: 0 });
    });

    it('认不出的剧本行被拒、不影响其余行', () => {
        const chaos = createDevChaos();
        const applied = chaos.apply(['status=500', '这不是剧本']);
        expect(applied.rejected).toEqual(['这不是剧本']);
        expect(applied.state.cites).toEqual(['status=500']);
    });

    it('预设每条都能被解析（文案与剧本不能漂开）', () => {
        const chaos = createDevChaos();
        for (const preset of CHAOS_PRESETS) {
            const applied = chaos.apply(preset.faults);
            expect(applied.rejected, preset.id).toEqual([]);
            expect(applied.state.enabled, preset.id).toBe(true);
        }
    });
});
