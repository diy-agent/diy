// next-request.test.ts —— 「下次请求」预览是两份全文文本的透传（基线 + 预估）。

import { describe, expect, it } from 'vitest';

import type { NextRequestEstimate } from '@diy-agent/entity-runtime';

import { nextRequestPreview } from '../server/next-request';

const BASELINE: NextRequestEstimate = {
    at: '2026-12-17T00:00:00.000Z',
    modelKey: 'stub/m',
    running: false,
    text: '{\n  "model": "m",\n  "messages": [\n    { "role": "assistant", "content": "在" }\n  ]\n}',
};
const ESTIMATE: NextRequestEstimate = {
    ...BASELINE,
    text: '{\n  "model": "m",\n  "messages": [\n    { "role": "assistant", "content": "在" },\n    { "role": "user", "content": "abc" }\n  ]\n}',
};

describe('下次请求预览：全文透传', () => {
    it('previous 是当前上下文基线，next 是拼了增量/草稿的预估；note 原样带出', async () => {
        const out = await nextRequestPreview({
            chatId: 'chat:1',
            estimate: { ...ESTIMATE, note: '房间没有 cwd' },
            baseline: BASELINE,
        });
        expect(out).toMatchObject({
            ok: true,
            chatId: 'chat:1',
            modelKey: 'stub/m',
            running: false,
            next: { text: ESTIMATE.text },
            previous: { text: BASELINE.text },
            note: '房间没有 cwd',
        });
    });

    it('没有 note 时不带 note 字段', async () => {
        const out = await nextRequestPreview({ chatId: 'chat:1', estimate: ESTIMATE, baseline: BASELINE });
        expect(out.note).toBeUndefined();
        expect(out.previous?.text).toBe(BASELINE.text);
    });
});
