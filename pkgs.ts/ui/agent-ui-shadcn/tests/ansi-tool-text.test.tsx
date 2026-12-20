// ansi-tool-text.test.tsx —— shell 工具输出渲染（u10 流式 live / u11 ANSI 色码）。

import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { ChatViewProvider, ToolText, ToolRow, ansiStyleClass } from '@diy-agent/agent-ui-shadcn';

describe('AnsiText 样式映射', () => {
    it('前景色 / 粗体 / 下划线 / 反显无颜色时走语义变量', () => {
        expect(ansiStyleClass({ fg: 'red' })).toBe('text-red-500');
        expect(ansiStyleClass({ fg: 'bright-green', bold: true })).toBe('text-green-400 font-semibold');
        expect(ansiStyleClass({ underline: true, dim: true })).toBe('opacity-60 underline underline-offset-2');
        expect(ansiStyleClass({ inverse: true })).toBe('bg-foreground text-background');
        expect(ansiStyleClass({})).toBe('');
    });

    it('ToolText ansi：色码变成 span class，控制符不出现在输出里', () => {
        const html = renderToStaticMarkup(
            <ChatViewProvider ports={{}}>
                <ToolText label="输出" text={'\u001b[31m红字\u001b[0m 普通\u001b[39m'} live ansi />
            </ChatViewProvider>,
        );
        expect(html).toContain('红字');
        expect(html).toContain('text-red-500');
        expect(html).toContain('普通');
        expect(html).not.toContain('\u001b');
        // live：上限内滚动（max-h-64），不裁 120 字、不出现「历史里只带前 120 字」
        expect(html).toContain('max-h-64');
        expect(html).not.toContain('只带前');
    });

    it('ToolText 非 live + ansi：折叠态是纯文本预览，展开后才渲染色码', () => {
        const html = renderToStaticMarkup(
            <ChatViewProvider ports={{}}>
                <ToolText label="输出" text={'\u001b[32m绿色\u001b[0m'} ansi />
            </ChatViewProvider>,
        );
        expect(html).toContain('绿色');
        expect(html).not.toContain('\u001b');
        // 未展开时是纯文本预览（不出现 color class）
        expect(html).not.toContain('text-green-500');
    });
});

describe('ToolRow：运行中的 shell 工具', () => {
    it('运行中展开 + 输出流式框 live（ansi 渲染）', () => {
        const html = renderToStaticMarkup(
            <ChatViewProvider ports={{}}>
                <ToolRow
                    live
                    tool={{
                        kind: 'tool',
                        id: 'tool-1',
                        name: 'bash',
                        args: { command: 'ls', cwd: '/tmp', description: '列目录' },
                        result: '\u001b[33m正在跑\u001b[0m\n第 2 行',
                        state: 'running',
                    }}
                />
            </ChatViewProvider>,
        );
        expect(html).toContain('列目录');
        expect(html).toContain('正在跑');
        expect(html).toContain('text-yellow-500');
        expect(html).not.toContain('\u001b');
        // 运行中默认展开（不然看不到实时输出）；流式输出框有滚动上限
        expect(html).toContain('max-h-64');
    });

    it('运行中的 shell 输出若以 --- 开头，不被当成 bash 头拆走（只有完成后的结果才有头）', () => {
        const html = renderToStaticMarkup(
            <ChatViewProvider ports={{}}>
                <ToolRow
                    live
                    tool={{
                        kind: 'tool',
                        id: 'tool-2',
                        name: 'bash',
                        args: { command: 'cat note.md', cwd: '/tmp', description: '读笔记' },
                        result: '---\nkey: value\n---\n正文行',
                        state: 'running',
                    }}
                />
            </ChatViewProvider>,
        );
        expect(html).toContain('key: value');
        expect(html).toContain('正文行');
    });
});
