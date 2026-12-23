// a2ui-hint.test.ts —— 聊天直接吐 UI 的模型侧说明（#108 · A2UI 1.0）
import { describe, expect, it } from 'vitest';

import { A2UI_HINT_BODY } from '../src/bot-runtime';

describe('A2UI_HINT_BODY（聊天吐 UI · 1.0）', () => {
    it('说清载体是 `a2ui` 围栏 + A2UI 1.0 三条消息', async () => {
        expect(A2UI_HINT_BODY).toContain('```a2ui');
        expect(A2UI_HINT_BODY).toContain('A2UI 1.0');
        expect(A2UI_HINT_BODY).toContain('"version":"1.0"');
        expect(A2UI_HINT_BODY).toContain('createSurface');
        expect(A2UI_HINT_BODY).toContain('updateComponents');
        expect(A2UI_HINT_BODY).toContain('updateDataModel');
    });

    it('钉住 1.0 形状：@path 绑定 / Text 只有 caption|body / Button action.event', async () => {
        expect(A2UI_HINT_BODY).toContain('"@path"');
        expect(A2UI_HINT_BODY).toContain('caption');
        expect(A2UI_HINT_BODY).toContain('"action":{"event":{"name"');
        expect(A2UI_HINT_BODY).toContain('v1_0/catalogs/basic/catalog.json');
    });

    it('不再把 weight 说成字重（Text 没有加粗字段），并指向知识库速查', async () => {
        expect(A2UI_HINT_BODY).not.toContain('weight:700');
        expect(A2UI_HINT_BODY).toContain('不是 font-weight');
        expect(A2UI_HINT_BODY).toContain('chat/a2ui');
        expect(A2UI_HINT_BODY).toContain('a2ui-express');
        expect(A2UI_HINT_BODY).toContain('mermaid');
        expect(A2UI_HINT_BODY).toContain('别只写文字列表');
    });

    it('例子本身带合法 catalogId 与 root（抄了就能画）', async () => {
        expect(A2UI_HINT_BODY).toContain('"id":"root"');
    });

    it('提醒 JSON 字符串里不能直接断行（裸换行 = 非法 JSON）', async () => {
        expect(A2UI_HINT_BODY).toContain('不能直接断行');
    });

    it('说清 Card 只吃单个 child（多个块要 Column），别写 Card([...])', async () => {
        expect(A2UI_HINT_BODY).toContain('Card` 只吃单个 `child');
        expect(A2UI_HINT_BODY).toContain('Card([t1, t2])');
    });

    it('说明 Express 组件变量名随意（前端统一规范化成 root + c1、c2…）', async () => {
        expect(A2UI_HINT_BODY).toContain('组件变量名随意');
        expect(A2UI_HINT_BODY).toContain('规范化');
    });
});
