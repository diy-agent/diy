// @vitest-environment happy-dom
// page-target.test.ts —— 稳定寻址（Locator 是条件不是元素）：agentId → role+name(+within) → text → ref。
//
// 钉的判据（批 14 实验里真出过事的四类）：
//   ① 重排 / 异步插入后，条件重解析仍指到正确元素（不是旧 index）；
//   ② 重名按钮 → ambiguous（拒绝执行），加 within 语境才能唯一；
//   ③ 元素被 aria-hidden / 隐藏 → stale；找不到 → not-found；
//   ④ 词是整词序列匹配（不做任意子串：Sync ≠ Syncing photos）；agentId 重复也是 ambiguous。

import { describe, expect, it } from 'vitest';

import {
    isDisabled,
    obstructionOf,
    resolvePageTarget,
    sameWords,
    spokenWords,
} from '@diy-agent/agent-ui';

describe('page-target：词序列匹配', () => {
    it('大小写 / 标点无关；整词匹配不做任意子串', () => {
        expect(spokenWords('保存 草稿！')).toEqual(['保存', '草稿']);
        expect(sameWords('Sync', 'sync')).toBe(true);
        expect(sameWords('Sync', 'Syncing photos')).toBe(false);
        expect(sameWords('保存', '保存草稿')).toBe(false);
    });
});

describe('page-target：agentId', () => {
    it('唯一 data-agent-id 命中', () => {
        document.body.innerHTML = `<button data-agent-id="form.save">保存</button>`;
        const res = resolvePageTarget({ agentId: 'form.save' });
        expect(res.status).toBe('found');
        expect(res.element?.textContent).toBe('保存');
        expect(res.match?.agentId).toBe('form.save');
    });

    it('同一个 agentId 多个 → ambiguous（不当第一个）', () => {
        document.body.innerHTML = `
            <button data-agent-id="item:edit">编辑</button>
            <button data-agent-id="item:edit">编辑</button>`;
        const res = resolvePageTarget({ agentId: 'item:edit' });
        expect(res.status).toBe('ambiguous');
        expect(res.count).toBe(2);
    });

    it('命中但 aria-hidden / hidden → stale', () => {
        document.body.innerHTML = `<main aria-hidden="true"><button data-agent-id="form.save">保存</button></main>`;
        const res = resolvePageTarget({ agentId: 'form.save' });
        expect(res.status).toBe('stale');
    });
});

describe('page-target：role + name（+ within）', () => {
    it('role + name 唯一命中', () => {
        document.body.innerHTML = `<button aria-label="保存草稿">💾</button>`;
        const res = resolvePageTarget({ role: 'button', name: '保存草稿' });
        expect(res.status).toBe('found');
        expect(res.match?.role).toBe('button');
        expect(res.match?.name).toBe('保存草稿');
    });

    it('重名按钮 → ambiguous；加 within 语境 → found', () => {
        // listitem 按 accname 规范没有「来自内容」的名字（只有 author 给的）：要能按 name 限定就靠 aria-label
        document.body.innerHTML = `
            <ul id="list">
                <li data-id="row-A"><span>项目 A</span><button>编辑</button></li>
                <li data-id="row-B" aria-label="项目 B"><span>项目 B</span><button>编辑</button></li>
            </ul>`;
        expect(resolvePageTarget({ role: 'button', name: '编辑' }).status).toBe('ambiguous');
        const scoped = resolvePageTarget({
            role: 'button',
            name: '编辑',
            within: { role: 'listitem', name: '项目 B' },
        });
        expect(scoped.status).toBe('found');
        expect(scoped.element?.closest('li')?.getAttribute('data-id')).toBe('row-B');
    });

    it('重排后按条件重解析还指到原来那个（DOM 节点换了也算）', () => {
        document.body.innerHTML = `
            <ul id="list">
                <li data-id="row-A"><span>项目 A</span><button data-agent-id="item:A:edit">编辑</button></li>
                <li data-id="row-B"><span>项目 B</span><button data-agent-id="item:B:edit">编辑</button></li>
            </ul>`;
        const list = document.getElementById('list')!;
        const rows = Array.from(list.children);
        const d = document.createElement('li');
        d.dataset.id = 'row-D';
        d.innerHTML = '<span>项目 D</span><button data-agent-id="item:D:edit">编辑</button>';
        // 新顺序：D, B, A（插入 + 重排）
        list.replaceChildren(d, rows[1]!, rows[0]!);
        const res = resolvePageTarget({ agentId: 'item:B:edit' });
        expect(res.status).toBe('found');
        expect(res.element?.closest('li')?.getAttribute('data-id')).toBe('row-B');
    });

    it('within 找不到 → not-found', () => {
        document.body.innerHTML = `<button>保存</button>`;
        const res = resolvePageTarget({
            role: 'button',
            name: '保存',
            within: { role: 'listitem', name: '不存在的行' },
        });
        expect(res.status).toBe('not-found');
    });

    it('input：label / placeholder 也算可访问名', () => {
        document.body.innerHTML = `
            <label for="title">文档标题</label>
            <input id="title" />
            <input placeholder="搜索项目" />`;
        expect(resolvePageTarget({ role: 'textbox', name: '文档标题' }).status).toBe('found');
        expect(resolvePageTarget({ role: 'textbox', name: '搜索项目' }).status).toBe('found');
    });
});

describe('page-target：text 与 ref', () => {
    it('text 整词匹配、只取最深元素', () => {
        document.body.innerHTML = `<div><span>生成</span><span>生成报告</span></div>`;
        const res = resolvePageTarget({ text: '生成' });
        expect(res.status).toBe('found');
        expect(res.element?.tagName).toBe('SPAN');
        expect(res.element?.textContent).toBe('生成');
        expect(resolvePageTarget({ text: '生成报告' }).status).toBe('found');
    });

    it('ref：经 resolveRef 解析；元素不在 / 返回 null → stale；没接解析器 → not-found', () => {
        document.body.innerHTML = `<button id="save">保存</button>`;
        const save = document.getElementById('save')!;
        expect(
            resolvePageTarget({ ref: 'e1' }, { resolveRef: (ref) => (ref === 'e1' ? save : null) }).status,
        ).toBe('found');
        expect(resolvePageTarget({ ref: 'e2' }, { resolveRef: () => null }).status).toBe('stale');
        expect(resolvePageTarget({ ref: 'e1' }).status).toBe('not-found');
    });

    it('参照元素脱离 DOM → stale', () => {
        document.body.innerHTML = `<div id="host"><button>保存</button></div>`;
        const button = document.querySelector('button')!;
        document.getElementById('host')!.innerHTML = '<button>保存</button>';
        const res = resolvePageTarget({ ref: 'e1' }, { resolveRef: () => button });
        expect(res.status).toBe('stale');
    });
});

describe('page-target：disabled / 空条件', () => {
    it('isDisabled 认 disabled 与 aria-disabled', () => {
        document.body.innerHTML = `<button disabled>禁用</button><div aria-disabled="true"></div>`;
        const [button, div] = Array.from(document.querySelectorAll('button, div'));
        expect(isDisabled(button!)).toBe(true);
        expect(isDisabled(div!)).toBe(true);
        document.body.innerHTML = `<button>可用</button>`;
        expect(isDisabled(document.querySelector('button')!)).toBe(false);
    });

    it('空 target → not-found（说清要给什么）', () => {
        document.body.innerHTML = `<button>保存</button>`;
        const res = resolvePageTarget({});
        expect(res.status).toBe('not-found');
        expect(res.reason).toContain('agentId');
    });
});

describe('page-target：遮挡判定 obstructionOf（u47）', () => {
    function giveBox(el: Element): void {
        el.getBoundingClientRect = () =>
            ({
                left: 100,
                top: 100,
                right: 200,
                bottom: 140,
                width: 100,
                height: 40,
                x: 100,
                y: 100,
                toJSON: () => ({}),
            }) as DOMRect;
    }
    function hitTest(hit: Element | null): void {
        (document as unknown as { elementFromPoint: (x: number, y: number) => Element | null }).elementFromPoint =
            () => hit;
    }

    it('命中自己 / 子元素 → 不算被挡', () => {
        document.body.innerHTML = `<button id="save"><span>保存</span></button>`;
        const button = document.getElementById('save')!;
        giveBox(button);
        hitTest(button);
        expect(obstructionOf(button)).toBeUndefined();
        hitTest(button.querySelector('span')!);
        expect(obstructionOf(button)).toBeUndefined();
    });

    it('被页面助手浮窗挡住 → 说清楚是浮窗', () => {
        document.body.innerHTML = `
            <button id="save">保存</button>
            <div data-page-assistant-root><div id="bubble">页面助手</div></div>`;
        const button = document.getElementById('save')!;
        giveBox(button);
        hitTest(document.getElementById('bubble')!);
        expect(obstructionOf(button)).toContain('页面助手浮窗');
    });

    it('被 sticky / fixed 顶栏挡住 → 说清楚吸顶 / 固定', () => {
        document.body.innerHTML = `<header id="top" style="position: sticky">顶栏</header><button id="save">保存</button>`;
        const button = document.getElementById('save')!;
        giveBox(button);
        hitTest(document.getElementById('top')!);
        expect(obstructionOf(button) ?? '').toContain('吸顶');
    });

    it('开着模态弹窗、目标在弹窗外 → 拒；弹窗里的不拦', () => {
        document.body.innerHTML = `<div role="dialog" aria-modal="true">弹窗</div><button id="save">保存</button>`;
        const button = document.getElementById('save')!;
        expect(obstructionOf(button) ?? '').toContain('弹窗');
        const inside = document.createElement('button');
        inside.textContent = '确定';
        document.querySelector('[role="dialog"]')!.appendChild(inside);
        expect(obstructionOf(inside)).toBeUndefined();
    });

    it('拿不到布局（bbox 全 0）→ 不判（不误拒）', () => {
        document.body.innerHTML = `<button id="save">保存</button>`;
        const button = document.getElementById('save')!;
        hitTest(null);
        expect(obstructionOf(button)).toBeUndefined();
    });
});
