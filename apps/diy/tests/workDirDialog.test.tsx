// @vitest-environment happy-dom
// workDirDialog.test.tsx —— Work 卡「工作目录」弹窗（Work #352 u8）。
//
// 钉：列路径 + 顶层条目（目录带子项数 / 文件带大小）+ brief.md 全文；目录不存在给提示。
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import * as React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    workDir: vi.fn(),
    workDirFile: vi.fn(),
}));

vi.mock('@diy-agent/entity-chat', async () => {
    return {
        diy: { works: { workDir: mocks.workDir, workDirFile: mocks.workDirFile } },
        Modal: ({ children }: { children?: React.ReactNode }) => React.createElement('div', null, children),
    };
});

vi.mock('@diy-agent/ui-shadcn', () => ({
    Button: (props: { children?: React.ReactNode } & Record<string, unknown>) =>
        React.createElement('button', props, props.children as React.ReactNode),
}));

const { WorkDirDialog } = await import('../src/workbench/WorkDirDialog');

declare global {
    // eslint-disable-next-line no-var
    var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
    mocks.workDir.mockReset();
    mocks.workDirFile.mockReset();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
});

async function renderDialog(): Promise<string> {
    await act(async () => {
        root.render(React.createElement(WorkDirDialog, { workId: 'w1', workTitle: '带目录', onClose: () => {} }));
        await flush();
    });
    return container.innerHTML;
}

describe('WorkDirDialog：工作目录只读浏览（Work #352 u8）', () => {
    it('显示路径 / 顶层条目（目录子项数 + 文件大小）/ brief.md 全文', async () => {
        mocks.workDir.mockResolvedValue({
            workDir: '/data/tasks/2027-01-02/w1',
            exists: true,
            brief: '工作定义：先读我\n',
            entries: [
                { name: 'brief.md', kind: 'file', size: 20 },
                { name: 'notes', kind: 'dir', count: 2 },
            ],
        });
        const html = await renderDialog();
        expect(mocks.workDir).toHaveBeenCalledWith('w1');
        expect(html).toContain('/data/tasks/2027-01-02/w1');
        expect(html).toContain('notes/');
        expect(html).toContain('2 项');
        expect(html).toContain('brief.md');
        expect(html).toContain('工作定义：先读我');
    });

    it('目录还没建 → 给提示（不报错）', async () => {
        mocks.workDir.mockResolvedValue({ workDir: '/data/tasks/2027-01-02/w1', exists: false, entries: [] });
        const html = await renderDialog();
        expect(html).toContain('/data/tasks/2027-01-02/w1');
        expect(html).toContain('目录还没建');
    });

    it('点文件名 → 展开只读预览；再点收起（Work #354 u5）', async () => {
        mocks.workDir.mockResolvedValue({
            workDir: '/data/tasks/2027-01-02/w1',
            exists: true,
            entries: [
                { name: 'brief.md', kind: 'file', size: 20 },
                { name: 'notes', kind: 'dir', count: 2 },
            ],
        });
        mocks.workDirFile.mockResolvedValue({
            path: 'brief.md',
            size: 20,
            kind: 'text',
            content: '工作定义：先读我\n',
        });
        await renderDialog();
        expect(mocks.workDirFile).not.toHaveBeenCalled();

        const fileButton = () => container.querySelector<HTMLButtonElement>('[data-workdir-file="brief.md"]');
        await act(async () => {
            fileButton()?.click();
            await flush();
        });
        expect(mocks.workDirFile).toHaveBeenCalledWith('w1', 'brief.md');
        expect(container.innerHTML).toContain('预览：brief.md');
        expect(container.innerHTML).toContain('工作定义：先读我');

        await act(async () => {
            fileButton()?.click();
            await flush();
        });
        expect(container.innerHTML).not.toContain('预览：brief.md');
    });

    it('二进制 / 过大文件 → 不预览，给提示', async () => {
        mocks.workDir.mockResolvedValue({
            workDir: '/data/tasks/2027-01-02/w1',
            exists: true,
            entries: [
                { name: 'bin.dat', kind: 'file', size: 3 },
                { name: 'big.log', kind: 'file', size: 300000 },
            ],
        });
        mocks.workDirFile.mockResolvedValueOnce({ path: 'bin.dat', size: 3, kind: 'binary' });
        await renderDialog();
        await act(async () => {
            container.querySelector<HTMLButtonElement>('[data-workdir-file="bin.dat"]')?.click();
            await flush();
        });
        expect(container.innerHTML).toContain('二进制 / 非文本文件，不预览');

        mocks.workDirFile.mockResolvedValueOnce({ path: 'big.log', size: 300000, kind: 'too-large' });
        await act(async () => {
            container.querySelector<HTMLButtonElement>('[data-workdir-file="big.log"]')?.click();
            await flush();
        });
        expect(container.innerHTML).toContain('上限 256 KB');
    });

    it('RPC 失败 → 显示错误', async () => {
        mocks.workDir.mockRejectedValue(new Error('Work 不存在：w1'));
        const html = await renderDialog();
        expect(html).toContain('读取工作目录失败');
        expect(html).toContain('Work 不存在：w1');
    });
});
