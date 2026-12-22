// @vitest-environment happy-dom
// ansi-tool-text.test.tsx —— 工具卡片：默认折叠 + 惰性解析（u21）、源码图标看调用原文（u22）、
// shell 终端式正文（u23）、ANSI 样式映射（u11）。

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ChatViewProvider, ShellTerm, ToolRow, ansiStyleClass } from '@diy-agent/agent-ui-shadcn';

declare global {
    // eslint-disable-next-line no-var
    var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

describe('AnsiText 样式映射', () => {
    it('前景色 / 粗体 / 下划线 / 反显无颜色时走语义变量', () => {
        expect(ansiStyleClass({ fg: 'red' })).toBe('text-red-500');
        expect(ansiStyleClass({ fg: 'bright-green', bold: true })).toBe('text-green-400 font-semibold');
        expect(ansiStyleClass({ underline: true, dim: true })).toBe('opacity-60 underline underline-offset-2');
        expect(ansiStyleClass({ inverse: true })).toBe('bg-foreground text-background');
        expect(ansiStyleClass({})).toBe('');
    });
});

describe('ShellTerm：终端式正文（u23）', () => {
    it('cwd$ 命令 + 输出（ANSI 渲染）+ 底部「输出 · 大小 / 行数」', () => {
        const html = renderToStaticMarkup(
            <ChatViewProvider ports={{}}>
                <ShellTerm
                    prompt="~/git/diy/diy"
                    command="for i in 1 2 3 4; do echo 第 ${i} 步; done"
                    text={'\u001b[31m第 1 步\u001b[0m\n第 2 步\n'}
                    stat="输出 · 1KB / 17 行"
                />
            </ChatViewProvider>,
        );
        expect(html).toContain('~/git/diy/diy$');
        expect(html).toContain('for i in 1 2 3 4');
        expect(html).toContain('第 1 步');
        expect(html).toContain('text-red-500');
        expect(html).toContain('输出 · 1KB / 17 行');
        expect(html).not.toContain('\u001b');
    });

    it('带 YAML 头的结果只渲染正文；历史裁过的头（无闭合 ---）不把头字段吐到终端', () => {
        const head = '---\nok: true\nexit_code: 0\n---\n';
        const full = renderToStaticMarkup(
            <ChatViewProvider ports={{}}>
                <ShellTerm prompt="~" command="echo hi" text={`${head}hello\n`} />
            </ChatViewProvider>,
        );
        expect(full).toContain('hello');
        expect(full).not.toContain('exit_code');

        const trimmed = renderToStaticMarkup(
            <ChatViewProvider ports={{}}>
                <ShellTerm
                    prompt="~"
                    command="ls"
                    text={'---\nok: true\nexit_code: 0\n…（历史里只带前 120 字）'}
                />
            </ChatViewProvider>,
        );
        expect(trimmed).not.toContain('exit_code');
        expect(trimmed).not.toContain('ok: true');
    });
});

describe('ToolRow：默认折叠 + 源码图标（u21 / u22）', () => {
    it('运行中的 shell 默认折叠：只显示标题一行，不渲染输出、不解析 ANSI', () => {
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
        // 标题行保持原来的模式：图标 + cwd + description（取消分隔线）
        expect(html).toContain('bash');
        expect(html).toContain('列目录');
        expect(html).toContain('/tmp:');
        // 源码图标：所有工具卡片都有
        expect(html).toContain('查看调用原文');
        // 折叠态不挂正文：既没有终端正文，也没有解析出来的色码
        expect(html).not.toContain('shell-term');
        expect(html).not.toContain('text-yellow-500');
        expect(html).not.toContain('正在跑');
    });

    it('非 shell 工具同样带源码图标（统一卡片）', () => {
        const html = renderToStaticMarkup(
            <ChatViewProvider ports={{}}>
                <ToolRow
                    live={false}
                    tool={{
                        kind: 'tool',
                        id: 'tool-2',
                        name: 'read_file',
                        args: { path: '/tmp/a.txt' },
                        result: 'hello',
                        state: 'ok',
                    }}
                />
            </ChatViewProvider>,
        );
        expect(html).toContain('read_file');
        expect(html).toContain('查看调用原文');
    });
});

describe('ToolRow 交互：点击展开才解析（u21）；源码图标看调用原文（u22）', () => {
    let container: HTMLDivElement;
    let root: Root;

    beforeEach(() => {
        container = document.createElement('div');
        document.body.appendChild(container);
        root = createRoot(container);
    });

    afterEach(() => {
        act(() => root.unmount());
        container.remove();
    });

    const click = async (element: Element): Promise<void> => {
        await act(async () => {
            element.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        });
    };

    it('折叠态无输出 → 点标题展开看到终端正文（含 ANSI）→ 点源码图标看调用原文', async () => {
        await act(async () => {
            root.render(
                <ChatViewProvider ports={{}}>
                    <ToolRow
                        live={false}
                        tool={{
                            kind: 'tool',
                            id: 'tool-1',
                            name: 'bash',
                            args: { command: 'printf hi', cwd: '/tmp', description: '试一下' },
                            result: '\u001b[32mok\u001b[0m\n',
                            state: 'ok',
                        }}
                    />
                </ChatViewProvider>,
            );
        });
        expect(container.querySelector('[data-slot="shell-term"]')).toBeNull();
        expect(container.textContent).not.toContain('ok');

        const trigger = container.querySelector('[data-slot="trace-collapsible-trigger"]');
        expect(trigger).not.toBeNull();
        await click(trigger!);
        expect(container.querySelector('[data-slot="shell-term"]')).not.toBeNull();
        expect(container.textContent).toContain('/tmp$');
        expect(container.textContent).toContain('printf hi');
        expect(container.textContent).toContain('ok');
        expect(container.textContent).toContain('输出 ·');
        expect(container.querySelector('[data-slot="shell-output"] .text-green-500')).not.toBeNull();

        const source = container.querySelector('button[aria-label="查看调用原文"]');
        expect(source).not.toBeNull();
        await click(source!);
        expect(container.textContent).toContain('调用原文');
        expect(container.textContent).toContain('printf hi');
    });

    it('历史裁过的内联结果（无 output ref）：不吐 YAML 头，且能点「加载全文」拿正文', async () => {
        let loaded = 0;
        await act(async () => {
            root.render(
                <ChatViewProvider
                    ports={{
                        loadToolOutput: async () => {
                            loaded += 1;
                            return '---\nok: true\nexit_code: 0\n---\n真正的正文\n';
                        },
                    }}
                >
                    <ToolRow
                        live={false}
                        tool={{
                            kind: 'tool',
                            id: 'tool-9',
                            name: 'bash',
                            args: { command: 'ls', cwd: '/tmp' },
                            result: '---\nok: true\nexit_code: 0\n…（历史里只带前 120 字）',
                            state: 'ok',
                        }}
                    />
                </ChatViewProvider>,
            );
        });
        const trigger = container.querySelector('[data-slot="trace-collapsible-trigger"]');
        await click(trigger!);
        const term = container.querySelector('[data-slot="shell-term"]');
        expect(term).not.toBeNull();
        expect(term!.textContent).not.toContain('exit_code');
        const loadButton = Array.from(term!.querySelectorAll('button')).find((b) =>
            (b.textContent ?? '').includes('加载全文'),
        );
        expect(loadButton).toBeDefined();
        await click(loadButton!);
        expect(loaded).toBe(1);
        expect(term!.textContent).toContain('真正的正文');
        expect(term!.textContent).not.toContain('exit_code');
    });

    it('失败态 shell 卡：与成功态同等解析结果头（耗时 / 退出码徽标 / 多行正文）', async () => {
        await act(async () => {
            root.render(
                <ChatViewProvider ports={{}}>
                    <ToolRow
                        live={false}
                        tool={{
                            kind: 'tool',
                            id: 'tool-fail',
                            name: 'bash',
                            args: { command: 'python3 x.py', cwd: '/tmp', description: '跑脚本' },
                            result:
                                '---\nok: false\nexit_code: 1\nduration_ms: 2978\ntruncated: false\n---\nTraceback (most recent call last):\n  File "x.py", line 1\nZeroDivisionError\n',
                            state: 'error',
                            durationMs: 2978,
                            exitCode: 1,
                        }}
                    />
                </ChatViewProvider>,
            );
        });
        const trigger = container.querySelector('[data-slot="trace-collapsible-trigger"]');
        // 失败卡默认展开（或点一下）：两种都兼容
        let term = container.querySelector('[data-slot="shell-term"]');
        if (term === null) {
            await click(trigger!);
            term = container.querySelector('[data-slot="shell-term"]');
        }
        expect(term).not.toBeNull();
        // 头部那行：耗时 + 退出码徽标（和成功态同一套字段）
        expect(container.textContent).toContain('3.0s');
        expect(container.textContent).toContain('退出 1');
        // 正文：多行 Traceback 完整可见，不吐 YAML 头字段
        expect(term!.textContent).toContain('Traceback (most recent call last):');
        expect(term!.textContent).toContain('ZeroDivisionError');
        expect(term!.textContent).not.toContain('exit_code');
        expect(term!.textContent).not.toContain('duration_ms');
    });

    it('失败态超长结果外置：预览 + 可点「加载全文」（与成功态同一条通道）', async () => {
        let loaded = 0;
        await act(async () => {
            root.render(
                <ChatViewProvider
                    ports={{
                        loadToolOutput: async () => {
                            loaded += 1;
                            return '---\nok: false\nexit_code: 2\nduration_ms: 50\ntruncated: true\n---\n全文尾巴\n';
                        },
                    }}
                >
                    <ToolRow
                        live={false}
                        tool={{
                            kind: 'tool',
                            id: 'tool-big-fail',
                            name: 'bash',
                            args: { command: 'cat big', cwd: '/tmp' },
                            state: 'error',
                            durationMs: 50,
                            exitCode: 2,
                            output: {
                                ref: 'runs/tool/2026-12-22/chat/tool-big-fail.txt',
                                bytes: 50_000,
                                lines: 1000,
                                truncated: true,
                                preview: {
                                    head: '---\nok: false\nexit_code: 2\nduration_ms: 50\ntruncated: true\n---\n预览开头',
                                    tail: '预览尾巴',
                                },
                            },
                        }}
                    />
                </ChatViewProvider>,
            );
        });
        const trigger = container.querySelector('[data-slot="trace-collapsible-trigger"]');
        let term = container.querySelector('[data-slot="shell-term"]');
        if (term === null) {
            await click(trigger!);
            term = container.querySelector('[data-slot="shell-term"]');
        }
        expect(term).not.toBeNull();
        expect(term!.textContent).toContain('预览开头');
        expect(term!.textContent).toContain('预览尾巴');
        expect(term!.textContent).not.toContain('exit_code');
        const loadButton = Array.from(term!.querySelectorAll('button')).find((b) =>
            (b.textContent ?? '').includes('加载全文'),
        );
        expect(loadButton).toBeDefined();
        await click(loadButton!);
        expect(loaded).toBe(1);
        expect(term!.textContent).toContain('全文尾巴');
    });
});
