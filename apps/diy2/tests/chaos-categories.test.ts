// chaos-categories.test.ts —— 故障注入预设的分类重排（批 21 / u52）：
// 分类只留两类（网络 / 上游 = network、上下文 / 缓存 = context），不再有旧的四套技术行话分类。
import { describe, expect, it } from 'vitest';

import { chaosCategoriesOf, chaosCategoryLabelOf } from '@diy-agent/entity-chat';

import { CONTEXT_CHAOS_PRESETS } from '@diy-agent/diy2-maintenance';
import { CHAOS_PRESETS } from '@diy-agent/diy2-maintenance';

describe('故障注入分类', () => {
    const all = [...CHAOS_PRESETS, ...CONTEXT_CHAOS_PRESETS];

    it('只分两类：network（网络 / 上游）与 context（上下文 / 缓存）', () => {
        expect(all.length).toBeGreaterThan(0);
        for (const preset of all) {
            expect(['network', 'context']).toContain(preset.category);
        }
        expect(chaosCategoryLabelOf('network')).toBe('网络 / 上游');
        expect(chaosCategoryLabelOf('context')).toBe('上下文 / 缓存');
        expect(chaosCategoriesOf(all)).toEqual(['network', 'context']);
    });

    it('类别与故障类型一致：network 是模型 fetch 故障、context 是 ctx: 前缀故障', () => {
        for (const preset of CHAOS_PRESETS) {
            expect(preset.category).toBe('network');
            expect(preset.faults.every((line) => !line.startsWith('ctx:'))).toBe(true);
        }
        for (const preset of CONTEXT_CHAOS_PRESETS) {
            expect(preset.category).toBe('context');
            expect(preset.faults.every((line) => line.startsWith('ctx:'))).toBe(true);
        }
    });
});
