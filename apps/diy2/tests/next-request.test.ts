// next-request.test.ts —— 「下次请求」预览只是两份全文文本的透传 / 缺基线说明（纯函数 + 临时目录）。

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import type { NextRequestEstimate } from '@diy-agent/entity-runtime';

import { nextRequestPreview } from '../server/next-request';

describe('下次请求预览：全文透传', () => {
    it('无基线时仍给 next.text，并用 note 说清为什么没有 previous', async () => {
        const home = mkdtempSync(join(tmpdir(), 'diy2-next-'));
        try {
            const estimate: NextRequestEstimate = {
                at: '2026-12-17T00:00:00.000Z',
                modelKey: 'stub/m',
                running: false,
                text: '{\n  "model": "m",\n  "messages": []\n}',
            };
            const out = await nextRequestPreview({ home, chatId: 'chat:1', estimate });
            expect(out).toMatchObject({
                ok: true,
                chatId: 'chat:1',
                modelKey: 'stub/m',
                running: false,
                next: { text: estimate.text },
            });
            expect(out.previous).toBeUndefined();
            expect(out.note).toContain('trace');
        } finally {
            rmSync(home, { recursive: true, force: true });
        }
    });
});
