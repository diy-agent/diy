// a2ui-hint.test.ts —— 聊天直接吐 UI 的模型侧说明（#108）
import { describe, expect, it } from 'vitest';

import { A2UI_HINT_BODY } from '../src/bot-runtime';

describe('A2UI_HINT_BODY（聊天吐 UI）', () => {
    it('说清载体是 `a2ui` 围栏 + A2UI v0.9 三条消息', () => {
        expect(A2UI_HINT_BODY).toContain('```a2ui');
        expect(A2UI_HINT_BODY).toContain('createSurface');
        expect(A2UI_HINT_BODY).toContain('updateComponents');
        expect(A2UI_HINT_BODY).toContain('updateDataModel');
    });

    it('例子本身带合法 catalogId 与 root（抄了就能画）', () => {
        expect(A2UI_HINT_BODY).toContain('https://a2ui.org/specification/v0_9/catalogs/basic/catalog.json');
        expect(A2UI_HINT_BODY).toContain('"id":"root"');
    });

    it('明写 v0.9 的 Button action 形状（{event:{name,context}}，不是 v0.8 的 {name}）', () => {
        expect(A2UI_HINT_BODY).toContain('"action":{"event":{"name"');
        expect(A2UI_HINT_BODY).toContain('v0.8');
        expect(A2UI_HINT_BODY).toContain('校验失败');
    });
});
