// read-image.test.ts —— read_image 的工具契约（2026-12-07 独立 vision 子请求）
//
// 判据：
//   ① question 必填；
//   ② execute 只把 question + 图片交给注入的 vision runner，返回 text；
//   ③ 不返回 file/content 图片块；
//   ④ 非图片文件直接拒绝。

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { AttachmentRef } from '@diy-agent/attachment/types';

import { readImageTool, type VisionReadInput } from '../../chat-tools/src/read-image';
import { testPricing, testProviderStrategies } from './support/inject';

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
let dir = '';
let imagePath = '';
let textPath = '';

beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'diy-read-image-'));
    imagePath = join(dir, 'shot.png');
    textPath = join(dir, 'note.txt');
    await writeFile(imagePath, PNG);
    await writeFile(textPath, 'not an image');
});

afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
});

function executeOf(tool: ReturnType<typeof readImageTool>) {
    return tool.execute as unknown as (
        input: { path: string; question: string },
        options: { abortSignal?: AbortSignal },
    ) => Promise<{ type: string; value: string; attachments?: AttachmentRef[] }>;
}

describe('read_image', () => {
    it('question 必填（空串在 schema 层就挡掉）', async () => {
        const tool = readImageTool({
            pricing: testPricing,
            providerStrategies: testProviderStrategies,
            modelKey: 'm',
            sessionId: 's',
        });
        const schema = tool.inputSchema as { safeParse: (v: unknown) => { success: boolean } };
        expect(schema.safeParse({ path: imagePath, question: '' }).success).toBe(false);
        expect(schema.safeParse({ path: imagePath, question: '读出按钮文字' }).success).toBe(true);
    });

    it('把 question + 图片交给 vision runner，只返回 text', async () => {
        const calls: VisionReadInput[] = [];
        const tool = readImageTool({
            pricing: testPricing,
            providerStrategies: testProviderStrategies,
            modelKey: 'vision-model',
            sessionId: 'bot:vision',
            runVision: async (input) => {
                calls.push(input);
                return '左侧有一个按钮';
            },
            adopt: async ({ name, mime }) =>
                ({
                    type: 'stored',
                    id: 'x',
                    relPath: 'x/shot.png',
                    kind: 'image',
                    mime,
                    bytes: 12,
                    displayName: name,
                    source: 'tool',
                    createdAt: 1,
                }) as AttachmentRef,
        });

        const out = await executeOf(tool)({ path: imagePath, question: '读出按钮文字' }, {});
        expect(calls).toHaveLength(1);
        expect(calls[0]?.question).toBe('读出按钮文字');
        expect(calls[0]?.mime).toBe('image/png');
        expect(calls[0]?.modelKey).toBe('vision-model');
        expect(calls[0]?.sessionId).toBe('bot:vision');
        expect(out.type).toBe('text');
        expect(out.value).toContain('左侧有一个按钮');
        // 绝不返回 file/content 图片块
        expect(JSON.stringify(out)).not.toContain('"type":"file"');
        expect(out.attachments?.[0]?.displayName).toBe('shot.png');
    });

    it('vision 返回空文本 ⇒ 明确报错，不返回空 tool result', async () => {
        const tool = readImageTool({
            pricing: testPricing,
            providerStrategies: testProviderStrategies,
            modelKey: 'vision-model',
            sessionId: 'bot:vision',
            runVision: async () => '   ',
        });
        await expect(executeOf(tool)({ path: imagePath, question: '读一下' }, {})).rejects.toThrow(/没有返回文字结论/);
    });

    it('非图片直接拒绝，不调用 vision', async () => {
        let called = false;
        const tool = readImageTool({
            pricing: testPricing,
            providerStrategies: testProviderStrategies,
            modelKey: 'vision-model',
            sessionId: 'bot:vision',
            runVision: async () => {
                called = true;
                return 'x';
            },
        });
        await expect(executeOf(tool)({ path: textPath, question: '读一下' }, {})).rejects.toThrow(/不是图片/);
        expect(called).toBe(false);
    });
});
