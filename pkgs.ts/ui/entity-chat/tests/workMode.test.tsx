// @vitest-environment happy-dom
// workMode.test.tsx —— 工作方式（输入框底栏 chip + 拼发送正文 + 本地持久化）。
//
// 2026-12-17 用户裁：引擎只给 step_next，规范来自**外部**（skill / 文本）—— 锁四件事：
//   1. 普通对话：正文一个字节都不动；
//   2. 技能：`/skill:<名>` 必须顶在最前（服务端按 `^/skill:` 展开 SKILL.md）；
//   3. 自定义：原文在前、规范在后；空白规范当普通对话；
//   4. chip 选单：能选「普通对话 / 技能 / 自定义规范…」，且当前项带勾；持久化读得回来。

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { WorkModeChip } from '../src/components/WorkModeChip';
import type { SkillRow } from '../src/skills';
import {
    applyWorkMode,
    loadWorkMode,
    NORMAL_WORK_MODE,
    saveWorkMode,
    workModeLabel,
} from '../src/workModes';

declare global {
    // eslint-disable-next-line no-var
    var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const SKILLS: readonly SkillRow[] = [
    { name: 'diy-dev', desc: 'diy 开发工作流', source: 'project', path: '/tmp/diy-dev/SKILL.md', userInvocable: true },
    { name: 'a2ui', desc: '聊天吐 UI 组件', source: 'global', path: '/tmp/a2ui/SKILL.md', userInvocable: true },
];

describe('workModes：拼正文（引擎只给 step_next，规范由外部给）', () => {
    it('普通对话：原样返回（不动一个字节）', () => {
        expect(applyWorkMode(NORMAL_WORK_MODE, '  实现用户管理模块  ')).toBe('  实现用户管理模块  ');
    });

    it('技能：/skill:<名> 顶在最前（服务端按 ^/skill: 展开 SKILL.md）', () => {
        expect(applyWorkMode({ kind: 'skill', skill: 'diy-dev' }, '实现 X')).toBe('/skill:diy-dev 实现 X');
        expect(applyWorkMode({ kind: 'skill', skill: 'diy-dev' }, '实现 X').startsWith('/skill:')).toBe(true);
    });

    it('自定义：原文在前、规范在后；空白规范当普通对话', () => {
        expect(applyWorkMode({ kind: 'custom', text: '每轮只做一步' }, '实现 X')).toBe('实现 X\n\n每轮只做一步');
        expect(applyWorkMode({ kind: 'custom', text: '   ' }, '实现 X')).toBe('实现 X');
    });

    it('label：三种来源各说人话', () => {
        expect(workModeLabel(NORMAL_WORK_MODE)).toBe('普通对话');
        expect(workModeLabel({ kind: 'skill', skill: 'diy-dev' })).toBe('技能：diy-dev');
        expect(workModeLabel({ kind: 'custom', text: 'x' })).toBe('自定义规范');
    });
});

describe('workModes：本地持久化', () => {
    beforeEach(() => {
        localStorage.clear();
    });

    it('存了技能 ⇒ 读回来还是技能；普通对话 = 不留 key', () => {
        saveWorkMode('chat:a', { kind: 'skill', skill: 'diy-dev' });
        expect(loadWorkMode('chat:a')).toEqual({ kind: 'skill', skill: 'diy-dev' });
        saveWorkMode('chat:a', NORMAL_WORK_MODE);
        expect(localStorage.getItem('diy2.workMode.chat:a')).toBeNull();
        expect(loadWorkMode('chat:a')).toEqual(NORMAL_WORK_MODE);
    });

    it('自定义文本读得回来；坏 JSON / 空文本退回普通对话', () => {
        saveWorkMode('chat:b', { kind: 'custom', text: '每轮只做一步' });
        expect(loadWorkMode('chat:b')).toEqual({ kind: 'custom', text: '每轮只做一步' });
        localStorage.setItem('diy2.workMode.chat:c', '{not json');
        expect(loadWorkMode('chat:c')).toEqual(NORMAL_WORK_MODE);
        localStorage.setItem('diy2.workMode.chat:d', JSON.stringify({ kind: 'custom', text: '   ' }));
        expect(loadWorkMode('chat:d')).toEqual(NORMAL_WORK_MODE);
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

    it('菜单列出 普通对话 / 技能 / 自定义规范…；选技能 ⇒ onChange 收到 skill 状态', async () => {
        const onChange = vi.fn();
        const onEditCustom = vi.fn();
        await act(async () => {
            root.render(
                <WorkModeChip value={NORMAL_WORK_MODE} skills={SKILLS} onChange={onChange} onEditCustom={onEditCustom} />,
            );
        });
        const trigger = container.querySelector('button[aria-haspopup="menu"]');
        expect(trigger?.getAttribute('aria-label')).toBe('工作方式：普通对话');

        await click(trigger!);
        const items = Array.from(document.querySelectorAll('[role="menuitem"]'));
        expect(items.length).toBe(4); // 普通对话 + 2 技能 + 自定义规范
        expect(items[0]!.textContent).toContain('普通对话');
        expect(items[1]!.textContent).toContain('/skill:diy-dev');
        expect(items[3]!.textContent).toContain('自定义规范');

        await click(items[1]!);
        expect(onChange).toHaveBeenCalledTimes(1);
        expect(onChange.mock.calls[0]![0]).toEqual({ kind: 'skill', skill: 'diy-dev' });
    });

    it('点「自定义规范…」⇒ 打开编辑（onEditCustom）', async () => {
        const onEditCustom = vi.fn();
        await act(async () => {
            root.render(
                <WorkModeChip
                    value={{ kind: 'custom', text: '每轮只做一步' }}
                    skills={SKILLS}
                    onChange={() => undefined}
                    onEditCustom={onEditCustom}
                />,
            );
        });
        expect(container.querySelector('button[aria-haspopup="menu"]')?.getAttribute('aria-label')).toBe(
            '工作方式：自定义规范',
        );
        await click(container.querySelector('button[aria-haspopup="menu"]')!);
        const items = Array.from(document.querySelectorAll('[role="menuitem"]'));
        const custom = items.find((item) => item.textContent?.includes('编辑自定义规范'));
        expect(custom).toBeDefined();
        await click(custom!);
        expect(onEditCustom).toHaveBeenCalledTimes(1);
    });
});
