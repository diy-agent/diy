// chaos-categories.test.ts —— 故障注入预设的分类（批 21 / u52，2026-12-23 新增 dom 类）：
// 三类：网络 / 上游（network）、上下文 / 缓存（context）、DOM / 外部干扰（dom）。
import { describe, expect, it } from 'vitest';

import { chaosCategoriesOf, chaosCategoryLabelOf } from '@diy-agent/entity-chat';

import { CONTEXT_CHAOS_PRESETS } from '@diy-agent/diy2-maintenance';
import { CHAOS_PRESETS } from '@diy-agent/diy2-maintenance';

import { DOM_CHAOS_PRESETS } from '../src/lib/dom-chaos';

describe('故障注入分类', () => {
    const all = [...CHAOS_PRESETS, ...CONTEXT_CHAOS_PRESETS, ...DOM_CHAOS_PRESETS];

    it('分三类：network（网络 / 上游）、context（上下文 / 缓存）、dom（DOM / 外部干扰）', () => {
        expect(all.length).toBeGreaterThan(0);
        for (const preset of all) {
            expect(['network', 'context', 'dom']).toContain(preset.category);
        }
        expect(chaosCategoryLabelOf('network')).toBe('网络 / 上游');
        expect(chaosCategoryLabelOf('context')).toBe('上下文 / 缓存');
        expect(chaosCategoryLabelOf('dom')).toBe('DOM / 外部干扰');
        expect(chaosCategoriesOf(all)).toEqual(['network', 'context', 'dom']);
    });

    it('类别与故障类型一致：network 是模型 fetch 故障、context 是 ctx: 前缀、dom 是 dom: 前缀', () => {
        for (const preset of CHAOS_PRESETS) {
            expect(preset.category).toBe('network');
            expect(preset.faults.every((line) => !line.startsWith('ctx:') && !line.startsWith('dom:'))).toBe(true);
        }
        for (const preset of CONTEXT_CHAOS_PRESETS) {
            expect(preset.category).toBe('context');
            expect(preset.faults.every((line) => line.startsWith('ctx:'))).toBe(true);
        }
        for (const preset of DOM_CHAOS_PRESETS) {
            expect(preset.category).toBe('dom');
            expect(preset.faults.every((line) => line.startsWith('dom:'))).toBe(true);
            // DOM 注入是浏览器本地执行，任何视图都可用（不写 views = 全视图）
            expect(preset.views).toBeUndefined();
        }
    });

    it('DOM 混沌覆盖四个案例：翻译障碍 / 翻译非障碍 / 扩展障碍 / 无痕迹未知', () => {
        const faults = DOM_CHAOS_PRESETS.flatMap((preset) => preset.faults).sort();
        expect(faults).toEqual(['dom:extension', 'dom:translate', 'dom:translate-quiet', 'dom:unknown']);
    });
});
