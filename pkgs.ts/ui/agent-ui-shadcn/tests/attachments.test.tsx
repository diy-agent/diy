// attachments.test.tsx —— 公共附件能力（批 18 / u58 第二刀）。

import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { createMockClient } from '@diy-agent/agent-client';
import type { AgentAttachmentRef, AgentSnapshot } from '@diy-agent/agent-protocol';
import { AgentProvider } from '@diy-agent/agent-ui';
import {
    AgentChatShadcn,
    AgentComposerShadcn,
    MessageAttachments,
    attachmentKindOf,
    attachmentLabelOf,
    attachmentSizeOf,
} from '@diy-agent/agent-ui-shadcn';

const REF = {
    id: 'att-1',
    displayName: '截图.png',
    mime: 'image/png',
    bytes: 2048,
    kind: 'image',
} as unknown as AgentAttachmentRef;

describe('附件显示归一（attachmentLabelOf / attachmentSizeOf / attachmentKindOf）', () => {
    it('兼容宿主字段名（displayName / bytes / kind）与通用字段名（name / size）', () => {
        expect(attachmentLabelOf(REF)).toBe('截图.png');
        expect(attachmentLabelOf({ id: 'a', name: 'a.txt' })).toBe('a.txt');
        expect(attachmentLabelOf({ id: 'a' })).toBe('a');
        expect(attachmentSizeOf(REF)).toBe(2048);
        expect(attachmentSizeOf({ id: 'a', size: 9 })).toBe(9);
        expect(attachmentKindOf(REF)).toBe('image');
        expect(attachmentKindOf({ id: 'a', mime: 'image/webp' })).toBe('image');
        expect(attachmentKindOf({ id: 'a', mime: 'text/plain' })).toBe('file');
    });
});

describe('MessageAttachments（气泡里的附件区）', () => {
    it('有 url 的图直接渲染；非图片显示文件条；没有附件什么都不画', () => {
        const image = renderToStaticMarkup(
            <MessageAttachments refs={[{ id: 'i', displayName: '图.png', kind: 'image', url: 'blob:preview' }]} />,
        );
        expect(image).toContain('data-message-attachments');
        expect(image).toContain('src="blob:preview"');

        const file = renderToStaticMarkup(
            <MessageAttachments refs={[{ id: 'f', displayName: '报告.pdf', mime: 'application/pdf', bytes: 2048 }]} />,
        );
        expect(file).toContain('报告.pdf');
        expect(file).toContain('2 KB');

        expect(renderToStaticMarkup(<MessageAttachments refs={[]} />)).toBe('');
        expect(renderToStaticMarkup(<MessageAttachments />)).toBe('');
    });
});

describe('AgentChatShadcn 渲染消息附件', () => {
    const SNAPSHOT: AgentSnapshot = {
        threadId: 'demo',
        seq: 2,
        items: [
            {
                id: 'u-1',
                seq: 1,
                at: 1000,
                type: 'chat',
                author: { id: 'human:me', name: '我', role: 'human' },
                text: '看看这张图',
                data: { attachments: [REF] },
            },
            {
                id: 'b-1',
                seq: 2,
                at: 1001,
                type: 'chat',
                author: { id: 'demo', name: '演示助手', role: 'bot' },
                text: '收到',
                data: { attachments: [{ id: 'f2', displayName: '日志.txt', mime: 'text/plain', bytes: 10 }] },
            },
        ],
        running: false,
    };

    it('人类与 bot 气泡里的 data.attachments 都渲染出附件区', () => {
        const html = renderToStaticMarkup(
            <AgentProvider client={createMockClient()} threadId="demo" initialSnapshot={SNAPSHOT}>
                <AgentChatShadcn />
            </AgentProvider>,
        );
        expect(html).toContain('data-message-attachments');
        expect(html).toContain('截图.png');
        expect(html).toContain('日志.txt');
    });
});

describe('AgentComposerShadcn 附件入口', () => {
    it('没有上传口 = 不支持：只有一个「添加（附件 / 技能）」按钮（菜单里附件项标不支持）', () => {
        const html = renderToStaticMarkup(
            <AgentComposerShadcn
                onSend={() => {}}
                skills={[{ name: 'demo', desc: '演示' }]}
                mentions={[{ id: 'demo-bot', name: '演示助手', isOwner: true }]}
            />,
        );
        expect(html).toContain('添加（附件 / 技能）');
        expect(html).not.toContain('上传中');
    });

    it('有上传口时渲染正常（菜单/附件行状态未展开）', () => {
        const html = renderToStaticMarkup(
            <AgentComposerShadcn
                onSend={() => {}}
                uploadAttachment={async () => REF}
                attachmentsKey="demo"
            />,
        );
        expect(html).toContain('添加（附件 / 技能）');
    });
});
