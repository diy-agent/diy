// @vitest-environment happy-dom
// workMode.test.tsx —— 工作方式（输入框底栏 chip + 发出去的正文）。
//
// 锁两件事：
//   1. 普通对话：正文一个字节都不动（选错 / 默认都不该给消息插东西）；
//   2. 选中「Agent 开发 / 自我复审」：正文 = 用户原文在前 + 工作规范在后（说明 step_next 循环），
//      且菜单点选能拿到该 mode（Promise / 点击事件在真组件上走得通）。

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { WorkModeChip } from '../src/components/WorkModeChip';
import { WORK_MODES, workModeOf, withWorkMode } from '../src/workModes';

declare global {
    // eslint-disable-next-line no-var
    var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

describe('workModes：发送时拼正文', () => {
    it('普通对话：原样返回（不动一个字节）', () => {
        expect(withWorkMode(workModeOf('normal'), '  实现用户管理模块  ')).toBe('  实现用户管理模块  ');
    });

    it('未知识别符退回普通对话，不抛错', () => {
        expect(workModeOf('nope').id).toBe('normal');
    });

    it('Agent 开发 / 自我复审：用户原文在前，规范在后，说了 step_next', () => {
        const mode = workModeOf('dev-review');
        const text = '实现用户管理模块，完成后创建 PR';
        const out = withWorkMode(mode, text);
        expect(out.startsWith(`${text}\n\n`)).toBe(true);
        expect(out).toContain('【工作方式：Agent 开发 / 自我复审】');
        expect(out).toContain('step_next');
        expect(out).toContain('全部完成就直接汇报');
    });

    it('所有带 instruction 的方式都写了「分轮 / step_next」这条关键约定', () => {
        for (const mode of WORK_MODES) {
            if (mode.instruction === undefined) continue;
            expect(mode.instruction).toContain('step_next');
        }
    });
});

describe('WorkModeChip：底栏选择', () => {
    let container: HTMLDivElement;
    let root: Root;

    beforeEach(async () => {
        container = document.createElement('div');
        document.body.appendChild(container);
        root = createRoot(container);
    });

    afterEach(() => {
        act(() => root.unmount());
        container.remove();
    });

    const click = async (element: Element) => {
        await act(async () => {
            element.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        });
    };

    it('点开菜单、选中另一项 ⇒ onChange 收到那个 mode；当前项只画勾', async () => {
        const onChange = vi.fn();
        await act(async () => {
            root.render(<WorkModeChip value={workModeOf('normal')} onChange={onChange} />);
        });
        const trigger = container.querySelector('button[aria-haspopup="menu"]');
        expect(trigger).not.toBeNull();
        expect(trigger?.getAttribute('aria-label')).toBe('工作方式：普通对话');

        await click(trigger!);
        const items = Array.from(document.querySelectorAll('[role="menuitem"]'));
        expect(items.length).toBe(WORK_MODES.length);
        // 当前项（普通对话）带勾、在菜单文字里能读出来
        expect(items[0]!.textContent).toContain('普通对话');
        expect(items[1]!.textContent).toContain('Agent 开发 / 自我复审');

        await click(items[1]!);
        expect(onChange).toHaveBeenCalledTimes(1);
        expect(onChange.mock.calls[0]![0]).toMatchObject({ id: 'dev-review' });
    });
});
