/** @vitest-environment happy-dom */
// workPlaceholderChat.test.tsx —— 没执行者的 Work 的禁用占位聊天窗（Work #312 u2）。
//
// 用户原话：「点击后不管有没有配置 worker 都打开聊天窗口，没有配置的，显示一个特殊状态的
// 聊天窗口，暂时禁用的窗口，告诉用户发生了啥」。
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@diy-agent/ui-shadcn', async () => {
    const React = await import('react');
    return {
        InputGroup: (props: Record<string, unknown>) =>
            React.createElement('div', props, props['children'] as never),
    };
});

const { WorkPlaceholderChat } = await import('../src/workbench/WorkPlaceholderChat');

declare global {
    // eslint-disable-next-line no-var
    var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
});

afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
});

describe('WorkPlaceholderChat（#312 u2）', () => {
    it('显示 Work 编号 + 标题、禁用态、原因说明；没有可点的发送 / 输入', async () => {
        await act(async () => {
            root.render(
                <WorkPlaceholderChat
                    placeholder={{
                        workId: 'w-1',
                        projectId: 'proj:1',
                        workTitle: '没派活的 Work',
                        number: 8,
                        reason: '这个 Work 还没有执行者（还没派 worker，也没有 owner 自做）。',
                    }}
                />,
            );
        });
        const rootEl = container.querySelector('[data-work-placeholder-chat="w-1"]');
        expect(rootEl).not.toBeNull();
        expect(rootEl?.getAttribute('data-work-placeholder-disabled')).toBe('true');
        expect(container.querySelector('[data-work-placeholder-title]')?.textContent).toContain('没派活的 Work');
        expect(container.textContent).toContain('#8');
        expect(container.textContent).toContain('还没有可用的聊天窗口');
        expect(container.querySelector('[data-work-placeholder-reason]')?.textContent).toContain('还没有执行者');
        // 输入区 disabled（data-composer-disabled + pointer-events-none），没有可用的文本输入框
        expect(container.querySelector('[data-composer-disabled]')).not.toBeNull();
        expect(container.querySelector('textarea, input')).toBeNull();
        expect(container.querySelector('[data-composer-disabled] .pointer-events-none')).not.toBeNull();
    });
});
