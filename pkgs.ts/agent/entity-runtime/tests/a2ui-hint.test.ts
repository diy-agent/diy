// a2ui-hint.test.ts —— 聊天直接吐 UI 的模型侧说明（#108 · A2UI 1.0）
//
// 2026-12-31（Work #325 u1）：规则全文并入内置技能 `diy-agent-a2ui/SKILL.md`（不再常驻 system）；
// 这里改读技能文件锁住同一份内容，system 里只剩 A2UI_HINT_BODY 的极短引用。
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { bundledSkillsDir } from '@diy-agent/skills';
import { A2UI_HINT_BODY } from '../src/bot-runtime';

const A2UI_SKILL = readFileSync(join(bundledSkillsDir(), 'diy-agent-a2ui', 'SKILL.md'), 'utf-8');

describe('A2UI_HINT_BODY（聊天吐 UI · 1.0）', () => {
    it('system 里只剩极短引用（指向内置技能 diy-agent-a2ui）', async () => {
        expect(A2UI_HINT_BODY).toContain('diy-agent-a2ui');
        expect(A2UI_HINT_BODY).not.toContain('```a2ui');
    });

    it('说清载体是 `a2ui` 围栏 + A2UI 1.0 三条消息', async () => {
        expect(A2UI_SKILL).toContain('```a2ui');
        expect(A2UI_SKILL).toContain('A2UI 1.0');
        expect(A2UI_SKILL).toContain('"version":"1.0"');
        expect(A2UI_SKILL).toContain('createSurface');
        expect(A2UI_SKILL).toContain('updateComponents');
        expect(A2UI_SKILL).toContain('updateDataModel');
    });

    it('钉住 1.0 形状：@path 绑定 / Text 只有 caption|body / Button action.event', async () => {
        expect(A2UI_SKILL).toContain('"@path"');
        expect(A2UI_SKILL).toContain('caption');
        expect(A2UI_SKILL).toContain('"action":{"event":{"name"');
        expect(A2UI_SKILL).toContain('v1_0/catalogs/basic/catalog.json');
    });

    it('不再把 weight 说成字重（Text 没有加粗字段），并指向知识库速查', async () => {
        expect(A2UI_SKILL).not.toContain('weight:700');
        expect(A2UI_SKILL).toContain('不是 font-weight');
        expect(A2UI_SKILL).toContain('chat/a2ui');
        expect(A2UI_SKILL).toContain('a2ui-express');
        expect(A2UI_SKILL).toContain('mermaid');
        expect(A2UI_SKILL).toContain('别只写文字列表');
    });

    it('例子本身带合法 catalogId 与 root（抄了就能画）', async () => {
        expect(A2UI_SKILL).toContain('"id":"root"');
    });

    it('提醒 JSON 字符串里不能直接断行（裸换行 = 非法 JSON）', async () => {
        expect(A2UI_SKILL).toContain('不能直接断行');
    });

    it('说清 Card 只吃单个 child（多个块要 Column），别写 Card([...])', async () => {
        expect(A2UI_SKILL).toContain('Card` 只吃单个 `child');
        expect(A2UI_SKILL).toContain('Card([t1, t2])');
    });

    it('说明 Express 组件变量名随意（前端统一规范化成 root + c1、c2…）', async () => {
        expect(A2UI_SKILL).toContain('组件变量名随意');
        expect(A2UI_SKILL).toContain('规范化');
    });
});
