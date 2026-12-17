// session-images.test.ts —— 附件怎么变成模型看得懂的文字（2026-12-07 统一子请求后）
//
// 判据：
//   ① 没有附件 ⇒ 原样返回；
//   ② 用户图片 ⇒ 只加「附件描述 + path + read_image 提示」，**不生成 file part**；
//   ③ 没有视觉模型 ⇒ 明说无法读取，不诱导调工具；
//   ④ 非图片 ⇒ 一行说明；
//   ⑤ tool 消息原样返回（旧图片由 media-scrub 处理，不再重建）。
//   ⑥ **有信封的条目**：附件说明并进 chat 正文，整份仍是合法 YAML
//      （信封移植后这是硬约束 —— 接在 YAML 后面就不再是 YAML 了，评审打回过一次）。

import { describe, expect, it } from 'vitest';
import { load } from 'js-yaml';

import type { AttachmentRef } from '@diy-agent/attachment/types';

import type { TranscriptEntry } from '@diy-agent/agent';
import { messageWithAttachments } from '@diy-agent/agent';
import { envelopeOf, renderParts } from '@diy-agent/agent';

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


describe('有信封的条目（信封移植后的硬约束）', () => {
    /** 房间投递那条路径产出的条目：结构 + 已渲染文本都在 */
    function envelopedEntry(attachments: AttachmentRef[]): TranscriptEntry {
        const parts = envelopeOf({
            text: '看这张图',
            author: { id: 'human:我', name: '我', color: '', role: 'human' },
        });
        return {
            message: { role: 'user', content: renderParts(parts) },
            envelope: parts,
            origin: 'public',
            attachments,
        };
    }

    it('附件说明并进 chat 正文 ⇒ 整份仍是合法 YAML，from 与正文都在', async () => {
        const message = await messageWithAttachments(envelopedEntry([SHOT]), { hasVision: true });
        expect(typeof message.content).toBe('string');
        const parsed = load(message.content as string) as {
            chat: Array<{ from: string; text: string }>;
        };
        expect(Object.keys(parsed)).toEqual(['chat']);
        expect(parsed.chat[0]!.from).toBe('human:我');
        expect(parsed.chat[0]!.text).toContain('看这张图');
        expect(parsed.chat[0]!.text).toContain('shot.png');
        // 说明不能出现在 YAML 之后（那会让整份不是 YAML）
        expect(parsed.chat[0]!.text).toContain('read_image');
    });

    it('多行正文 + 附件也解析得回来（块标量里含附件说明）', async () => {
        const parts = envelopeOf({
            text: '第一行\n\n第二段',
            author: { id: 'human:我', name: '我', color: '', role: 'human' },
        });
        const entry: TranscriptEntry = {
            message: { role: 'user', content: renderParts(parts) },
            envelope: parts,
            origin: 'public',
            attachments: [REPORT],
        };
        const message = await messageWithAttachments(entry, { hasVision: true });
        const parsed = load(message.content as string) as { chat: Array<{ text: string }> };
        expect(parsed.chat[0]!.text).toContain('第一行');
        expect(parsed.chat[0]!.text).toContain('第二段');
        expect(parsed.chat[0]!.text).toContain('report.pdf');
    });

    it('notify 段（机器事件）带附件说明 ⇒ 仍只产 notify，不冒出 chat', async () => {
        const parts = envelopeOf({
            text: '',
            author: { id: 'system:requirements', name: '账本', color: '', role: 'system' },
            notify: { kind: 'requirements', text: '账本新增' },
        });
        const entry: TranscriptEntry = {
            message: { role: 'user', content: renderParts(parts) },
            envelope: parts,
            origin: 'public',
            attachments: [REPORT],
        };
        const message = await messageWithAttachments(entry, { hasVision: true });
        const parsed = load(message.content as string) as { notify: Array<Record<string, unknown>>; chat?: unknown };
        expect(parsed.chat).toBeUndefined();
        expect(parsed.notify.some((item) => JSON.stringify(item).includes('report.pdf'))).toBe(true);
    });
});
