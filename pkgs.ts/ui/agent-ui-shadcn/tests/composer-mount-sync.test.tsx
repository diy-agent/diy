// @vitest-environment happy-dom
// composer-mount-sync.test.tsx —— 输入框挂载时不得把空串同步给外层（2026-12-26 草稿持久化方案 B）。
//
// bug（用户：刷新页面输入就没了）：ComposerEditor 挂载时 ChangePlugin 无条件 onChange('') →
// 外层 draft.setText('') → 草稿 store 把 composer 标成「本地已改」→ 跳过服务端草稿 →
// 600ms 后 flush 当成空内容 remove 把服务端草稿删掉。
//
// 判据：挂载时编辑器里没有用户输入，就**不调** onChange；程序化回灌（value 变化）仍然会同步
// （那是草稿恢复的路径，且外层 store 对等值写入是 no-op）。
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ComposerEditor } from '../src/composer-editor';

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

afterEach(() => {
    try {
        act(() => root.unmount());
    } catch {
        /* 用例里已卸载过 */
    }
    container.remove();
});

async function renderEditor(value: string, onChange: (text: string) => void): Promise<void> {
    await act(async () => {
        root.render(
            <ComposerEditor
                value={value}
                onChange={onChange}
                onKey={() => false}
                placeholder="说点什么"
                handleRef={{ current: null }}
            />,
        );
        // Lexical 的 editor.update 是异步提交的：让出微任务再断言
        await Promise.resolve();
    });
}

describe('ComposerEditor 挂载同步', () => {
    it('挂载时（无用户输入）不调用 onChange', async () => {
        const onChange = vi.fn();
        await renderEditor('', onChange);
        expect(onChange).not.toHaveBeenCalled();
    });

    it('value 恢复成非空草稿时编辑器内容跟着变（程序化回灌）', async () => {
        const onChange = vi.fn();
        await renderEditor('', onChange);
        await renderEditor('上次没发', onChange);
        const editor = container.querySelector<HTMLElement>('[contenteditable="true"]');
        expect(editor?.textContent).toBe('上次没发');
    });
});
