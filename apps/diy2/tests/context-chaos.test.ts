// context-chaos.test.ts —— 上下文/缓存混沌注入器的三条纪律（策略切换 / one-shot / off 全清）。
import { describe, expect, it } from 'vitest';

import { CONTEXT_CHAOS_PRESETS, createContextChaos, isContextFaultLine } from '../server/context-chaos';

describe('context-chaos 注入器', () => {
    it('策略 + one-shot 动作 + 未检出破坏：用掉即空、off 全清', () => {
        const chaos = createContextChaos({ now: () => 1000 });
        const applied = chaos.apply(['strategy=help-in-system', 'uncontrolled', 'undetected-break', 'bogus']);
        expect(applied.rejected).toEqual(['bogus']);
        expect(chaos.strategy()).toBe('help-in-system');
        expect(chaos.state().enabled).toBe(true);

        const action = chaos.take('bot-1');
        expect(action?.kind).toBe('uncontrolled-change');
        expect(action?.detail).toContain('uncontrolled');
        // one-shot：用掉就没了
        expect(chaos.take('bot-1')).toBeNull();
        expect(chaos.takeUndetectedBreak('bot-1')).toBe(true);
        expect(chaos.takeUndetectedBreak('bot-1')).toBe(false);

        const off = chaos.off();
        expect(off.enabled).toBe(false);
        expect(off.strategy).toBe('envelope-in-system');
    });

    it('预设剧本带 ctx: 前缀，剥前缀后都能被注入器接受', () => {
        const chaos = createContextChaos();
        for (const preset of CONTEXT_CHAOS_PRESETS) {
            expect(preset.faults.every(isContextFaultLine)).toBe(true);
            const lines = preset.faults.map((line) => line.replace(/^ctx:/, ''));
            expect(chaos.apply(lines).rejected).toEqual([]);
        }
    });
});
