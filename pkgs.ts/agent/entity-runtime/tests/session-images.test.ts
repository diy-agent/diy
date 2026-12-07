// session-images.test.ts —— 附件怎么变成模型看得懂的文字（2026-12-07 统一子请求后）
//
// 判据：
//   ① 没有附件 ⇒ 原样返回；
//   ② 用户图片 ⇒ 只加「附件描述 + path + read_image 提示」，**不生成 file part**；
//   ③ 没有视觉模型 ⇒ 明说无法读取，不诱导调工具；
//   ④ 非图片 ⇒ 一行说明；
//   ⑤ tool 消息原样返回（旧图片由 media-scrub 处理，不再重建）。

import { describe, expect, it } from 'vitest';

import type { AttachmentRef } from '@diy-agent/attachment/types';

import type { TranscriptEntry } from '../src/compaction';
import { messageWithAttachments } from '../src/session-images';

const SHOT: AttachmentRef = {
    type: 'stored',
    id: '2026-11-26/093012-a1b2c3d4/01-shot.png',
    relPath: '2026-11-26/093012-a1b2c3d4/01-shot.png',
    kind: 'image',
    mime: 'image/png',
    bytes: 4096,
    displayName: 'shot.png',
    source: 'paste',
    createdAt: 1_764_120_000_000,
    sha256: 'a'.repeat(64),
    image: { width: 1440, height: 900 },
};

const REPORT: AttachmentRef = {
    type: 'linked',
    id: 'ref-0123456789ab',
    path: '/Users/me/report.pdf',
    kind: 'file',
    mime: 'application/pdf',
    bytes: 4096,
    displayName: 'report.pdf',
    source: 'path',
    createdAt: 1_764_120_000_000,
};

function entry(attachments?: AttachmentRef[], text = '看这张'): TranscriptEntry {
    return {
        message: { role: 'user', content: text },
        origin: 'public',
        ...(attachments === undefined ? {} : { attachments }),
    };
}

const PATH = '/Users/me/.diy2/blobs/2026-11-26/093012-a1b2c3d4/01-shot.png';

describe('messageWithAttachments', () => {
    it('没有附件 ⇒ 原样返回', async () => {
        const source = entry();
        expect(await messageWithAttachments(source, { hasVision: true })).toBe(source.message);
    });

    it('用户图片 ⇒ 描述 + path + read_image 提示，不生成 file part', async () => {
        const message = await messageWithAttachments(entry([SHOT]), {
            hasVision: true,
            pathOf: () => PATH,
        });

        expect(message.role).toBe('user');
        expect(typeof message.content).toBe('string');
        const text = String(message.content);
        expect(text).toContain('看这张');
        expect(text).toContain('[图片附件]');
        expect(text).toContain('shot.png');
        expect(text).toContain('1440×900');
        expect(text).toContain(PATH);
        expect(text).toContain('read_image');
        expect(text).not.toContain('"type":"file"');
    });

    it('没有视觉模型 ⇒ 明说无法读取，不给 read_image 提示', async () => {
        const text = String(
            (await messageWithAttachments(entry([SHOT]), { hasVision: false, pathOf: () => PATH })).content,
        );
        expect(text).toContain('当前没有可用视觉模型');
        expect(text).not.toContain('需要读取内容时调用 read_image');
    });

    it('path 不可用 ⇒ 明说，不编一个路径', async () => {
        const text = String((await messageWithAttachments(entry([SHOT]), { hasVision: true })).content);
        expect(text).toContain('路径不可用');
        expect(text).not.toContain('path: ');
    });

    it('非图片 ⇒ 只留说明，不给 read_image', async () => {
        const text = String(
            (await messageWithAttachments(entry([REPORT], '帮我看看这个'), {
                hasVision: true,
                pathOf: () => '/tmp/report.pdf',
            })).content,
        );
        expect(text).toContain('[附件]');
        expect(text).toContain('report.pdf');
        expect(text).not.toContain('read_image');
    });

    it('tool 消息原样返回（不再按 ref 重建图片）', async () => {
        const source: TranscriptEntry = {
            message: {
                role: 'tool',
                content: [
                    {
                        type: 'tool-result',
                        toolCallId: 'c1',
                        toolName: 'read_image',
                        output: { type: 'text', value: 'done' },
                    },
                ],
            } as never,
            origin: 'self',
        };
        expect(await messageWithAttachments(source, { hasVision: true })).toBe(source.message);
    });
});
