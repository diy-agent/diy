// a2ui-mode.test.ts —— 「专门吐 A2UI」PoC 模式（仿 a2ui.open.bot composer）
import { describe, expect, it } from 'vitest';

import { A2UI_COMPOSER_HINT, A2UI_COMPOSER_SYSTEM_NOTE, a2uiModeFromEnv } from '../src/a2ui-mode';
import { A2UI_HINT_BODY, chatToolsHint } from '../src/bot-runtime';

const base = { chatType: 'task', remindMode: 'A' as const, jobsEnabled: false, visionAvailable: true };

describe('a2uiModeFromEnv', () => {
    it('缺省 off，可显式切 hint / composer', () => {
        expect(a2uiModeFromEnv({})).toBe('off');
        expect(a2uiModeFromEnv({ DIY_A2UI_MODE: 'off' })).toBe('off');
        expect(a2uiModeFromEnv({ DIY_A2UI_MODE: 'hint' })).toBe('hint');
        expect(a2uiModeFromEnv({ DIY_A2UI_MODE: 'composer' })).toBe('composer');
        expect(a2uiModeFromEnv({ DIY_A2UI_MODE: '1' })).toBe('composer');
        expect(a2uiModeFromEnv({ DIY_A2UI_MODE: 'nonsense' })).toBe('off');
    });
});

describe('chatToolsHint 的 a2ui 段', () => {
    it('默认（off）仍是原来的说明，行为不变', () => {
        const hint = chatToolsHint({ ...base, a2uiMode: 'off' });
        expect(hint['a2ui']).toBe(A2UI_HINT_BODY.trim());
    });

    it('hint / composer 换成专用提示词', () => {
        for (const mode of ['hint', 'composer'] as const) {
            const hint = chatToolsHint({ ...base, a2uiMode: mode });
            expect(hint['a2ui']).toBe(A2UI_COMPOSER_HINT.trim());
        }
    });
});

describe('A2UI_COMPOSER_HINT（仿 a2ui.open.bot）', () => {
    it('默认 a2ui-express，富组件走 a2ui JSON', () => {
        expect(A2UI_COMPOSER_HINT).toContain('`a2ui-express`');
        expect(A2UI_COMPOSER_HINT).toContain('`a2ui` JSON');
        expect(A2UI_COMPOSER_HINT).toContain('Chart');
        expect(A2UI_COMPOSER_HINT).toContain('ComparisonTable');
        expect(A2UI_COMPOSER_HINT).toContain('DataTable');
    });

    it('硬规则：每轮主体必须是围栏 / 禁 mermaid / 覆盖 AGENTS.md 分派', () => {
        expect(A2UI_COMPOSER_HINT).toContain('每一轮回答的主体必须是一个 A2UI 围栏');
        expect(A2UI_COMPOSER_HINT).toContain('禁止 mermaid');
        expect(A2UI_COMPOSER_HINT).toContain('覆盖 AGENTS.md');
        expect(A2UI_COMPOSER_HINT).toContain('架构');
    });

    it('带 Express 与 JSON 的可抄例子', () => {
        expect(A2UI_COMPOSER_HINT).toContain('```a2ui-express');
        expect(A2UI_COMPOSER_HINT).toContain('```a2ui');
        expect(A2UI_COMPOSER_HINT).toContain('"id":"root"');
    });
});

describe('A2UI_COMPOSER_SYSTEM_NOTE', () => {
    it('顶层硬覆盖：最终回复 = 一句结论 + 恰好一个围栏', () => {
        expect(A2UI_COMPOSER_SYSTEM_NOTE).toContain('恰好一个 A2UI 围栏');
        expect(A2UI_COMPOSER_SYSTEM_NOTE).toContain('禁止 mermaid');
        expect(A2UI_COMPOSER_SYSTEM_NOTE).toContain('优先于');
    });
});
