// page-bridge.test.ts —— 服务端「页面桥」（长轮询下发页面命令 / 回收结果）。

import { describe, expect, it } from 'vitest';

import { createPageA11yBridge } from '../src/page-bridge';

describe('createPageA11yBridge', () => {
    it('snapshot：poll 领到 a11y.snapshot 命令 → reply result 解掉快照；重复 reply 返回 false', async () => {
        const bridge = createPageA11yBridge();
        const pollPromise = bridge.poll(1000, ['snapshot', 'guide', 'act']);
        const snapshotPromise = bridge.snapshot(1000);
        const command = await pollPromise;
        expect(command?.method).toBe('a11y.snapshot');
        expect(bridge.reply({ requestId: command?.id ?? '', result: '- [0] button "开始迁移"' })).toBe(true);
        await expect(snapshotPromise).resolves.toBe('- [0] button "开始迁移"');
        expect(bridge.reply({ requestId: command?.id ?? '', result: 'x' })).toBe(false);
    });

    it('guide：poll 领到 page.guide（带 text / note）→ reply {found, matched}', async () => {
        const bridge = createPageA11yBridge();
        const pollPromise = bridge.poll(1000, ['snapshot', 'guide', 'act']);
        const guidePromise = bridge.guide({ text: '开始迁移', note: '点这里' }, 1000);
        const command = await pollPromise;
        expect(command?.method).toBe('page.guide');
        expect(command?.params).toEqual({ text: '开始迁移', note: '点这里' });
        expect(bridge.reply({ requestId: command?.id ?? '', result: { found: true, matched: '开始迁移' } })).toBe(true);
        await expect(guidePromise).resolves.toEqual({ found: true, matched: '开始迁移' });
    });

    it('guide 多步：steps + focus 原样透传，结果带 steps', async () => {
        const bridge = createPageA11yBridge();
        const pollPromise = bridge.poll(1000, ['snapshot', 'guide', 'act']);
        const guidePromise = bridge.guide(
            {
                steps: [{ text: '开始迁移', note: '第 1 步' }, { text: '看详情' }],
                focus: 1,
            },
            1000,
        );
        const command = await pollPromise;
        expect(command?.method).toBe('page.guide');
        expect(command?.params).toEqual({
            steps: [{ text: '开始迁移', note: '第 1 步' }, { text: '看详情' }],
            focus: 1,
        });
        bridge.reply({
            requestId: command?.id ?? '',
            result: { found: true, matched: '开始迁移', steps: [{ badge: '1', found: true }] },
        });
        await expect(guidePromise).resolves.toEqual({
            found: true,
            matched: '开始迁移',
            steps: [{ badge: '1', found: true }],
        });
    });

    it('semantics：poll 领到 semantic.snapshot → reply 语义树快照；只发给报了 semantic 能力的页面', async () => {
        const bridge = createPageA11yBridge();
        const oldPagePoll = bridge.poll(1000, ['snapshot', 'guide', 'act']);
        const semanticsPromise = bridge.semantics(1000);
        const command = await bridge.poll(1000, ['snapshot', 'guide', 'act', 'semantic']);
        expect(command?.method).toBe('semantic.snapshot');
        expect(command?.params).toEqual({});
        // 只报旧能力的页面领不到 semantic 命令（旧 poll 被新命令匹配不到，仍然挂着）
        void oldPagePoll;
        const tree = {
            kind: 'page',
            id: 'settings',
            title: '设置',
            children: [{ kind: 'region', id: 'flow-templates' }],
        };
        expect(bridge.reply({ requestId: command?.id ?? '', result: tree })).toBe(true);
        await expect(semanticsPromise).resolves.toEqual(tree);
    });

    it('guide 回 found:false 原样返回', async () => {
        const bridge = createPageA11yBridge();
        const pollPromise = bridge.poll(1000, ['snapshot', 'guide', 'act']);
        const guidePromise = bridge.guide({ text: '不存在的按钮' }, 1000);
        const command = await pollPromise;
        bridge.reply({ requestId: command?.id ?? '', result: { found: false } });
        await expect(guidePromise).resolves.toEqual({ found: false });
    });

    it('act：按编号 click / input / scroll 参数透传，回包转成 { ok, message?, error? }', async () => {
        const bridge = createPageA11yBridge();
        const poll1 = bridge.poll(1000, ['snapshot', 'guide', 'act']);
        const act1 = bridge.act({ action: 'click', index: 3 }, 1000);
        const command1 = await poll1;
        expect(command1?.method).toBe('page.act');
        expect(command1?.params).toEqual({ action: 'click', index: 3 });
        bridge.reply({ requestId: command1?.id ?? '', result: { ok: true, message: 'clicked' } });
        await expect(act1).resolves.toEqual({ ok: true, message: 'clicked' });

        const poll2 = bridge.poll(1000, ['snapshot', 'guide', 'act']);
        const act2 = bridge.act({ action: 'scroll', down: false, pages: 2 }, 1000);
        const command2 = await poll2;
        expect(command2?.params).toEqual({ action: 'scroll', down: false, pages: 2 });
        bridge.reply({ requestId: command2?.id ?? '', result: { ok: false, error: '找不到' } });
        await expect(act2).resolves.toEqual({ ok: false, error: '找不到' });
    });

    it('act target：稳定目标透传（空键裁掉、within 一层）；回包带 status / matched / ambiguousCount', async () => {
        const bridge = createPageA11yBridge();
        const poll = bridge.poll(1000, ['snapshot', 'guide', 'act']);
        const act = bridge.act(
            {
                action: 'click',
                target: { role: 'button', name: '编辑', within: { role: 'listitem', name: '项目 B' } },
            },
            1000,
        );
        const command = await poll;
        expect(command?.method).toBe('page.act');
        expect(command?.params).toEqual({
            action: 'click',
            target: { role: 'button', name: '编辑', within: { role: 'listitem', name: '项目 B' } },
        });
        bridge.reply({
            requestId: command?.id ?? '',
            result: { ok: false, status: 'ambiguous', error: '2 个候选', ambiguousCount: 2 },
        });
        await expect(act).resolves.toEqual({
            ok: false,
            status: 'ambiguous',
            error: '2 个候选',
            ambiguousCount: 2,
        });

        const poll2 = bridge.poll(1000, ['snapshot', 'guide', 'act']);
        const act2 = bridge.act({ action: 'click', target: { agentId: 'form.save' } }, 1000);
        const command2 = await poll2;
        expect(command2?.params).toEqual({ action: 'click', target: { agentId: 'form.save' } });
        bridge.reply({
            requestId: command2?.id ?? '',
            result: { ok: true, status: 'found', matched: 'button 「保存」(form.save)' },
        });
        await expect(act2).resolves.toEqual({
            ok: true,
            status: 'found',
            matched: 'button 「保存」(form.save)',
        });
    });

    it('页面断开（signal abort）：死 poll 立刻摘掉，下一条命令不会发给死连接', async () => {
        const bridge = createPageA11yBridge();
        const ac = new AbortController();
        const deadPoll = bridge.poll(5000, ['snapshot', 'guide', 'act'], {
            tabId: 'T',
            visible: true,
            signal: ac.signal,
        });
        ac.abort();
        await expect(deadPoll).resolves.toBeNull();
        // 发命令：不应立刻被死连接领走；活的新 poll 才拿得到
        const actPromise = bridge.act({ action: 'click', target: { agentId: 'x' } }, 1000);
        const livePoll = bridge.poll(1000, ['snapshot', 'guide', 'act'], { tabId: 'T', visible: true });
        const command = await livePoll;
        expect(command?.method).toBe('page.act');
        bridge.reply({ requestId: command?.id ?? '', result: { ok: true, status: 'found' } });
        await expect(actPromise).resolves.toEqual({ ok: true, status: 'found' });
    });

    it('没有页面：超时报错；poll 超时返回 null', async () => {
        const bridge = createPageA11yBridge();
        await expect(bridge.snapshot(30)).rejects.toThrow('页面没有响应');
        await expect(bridge.guide({ text: 'x' }, 30)).rejects.toThrow('页面没有响应');
        await expect(bridge.poll(10, ['snapshot', 'guide', 'act'])).resolves.toBeNull();
    });

    it('caps 路由：旧页面（没报 act）不会抢走 page.act 命令，命令等兼容页面来领', async () => {
        const bridge = createPageA11yBridge();
        const oldPoll = bridge.poll(30, ['snapshot']); // 旧页面：只会 snapshot
        const actPromise = bridge.act({ action: 'click', index: 3 }, 500);
        // 旧页面 30ms 超时拿不到命令
        await expect(oldPoll).resolves.toBeNull();
        // 新页面来领（带 act）→ 立刻拿到
        const newPoll = bridge.poll(500, ['snapshot', 'guide', 'act']);
        const command = await newPoll;
        expect(command?.method).toBe('page.act');
        bridge.reply({ requestId: command?.id ?? '', result: { ok: true, message: 'clicked' } });
        await expect(actPromise).resolves.toEqual({ ok: true, message: 'clicked' });
    });

    it('caps 路由：没有 caps 的 poll 不领任何命令', async () => {
        const bridge = createPageA11yBridge();
        await expect(bridge.poll(10)).resolves.toBeNull();
    });

    it('活跃 tab 路由：隐藏标签页 / 非活跃标签页不领命令，前台可见的那个领', async () => {
        const bridge = createPageA11yBridge();
        const hidden = bridge.poll(30, ['snapshot', 'guide', 'act'], { tabId: 'bg', visible: false });
        const snapshotPromise = bridge.snapshot(500);
        await expect(hidden).resolves.toBeNull();
        // 活跃 tab A 没在轮询；tab B 可见但此前 A 更晚见过 → 以最近一次可见 poll 为准
        const pollA = bridge.poll(500, ['snapshot', 'guide', 'act'], { tabId: 'A', visible: true });
        const command = await pollA;
        expect(command?.method).toBe('a11y.snapshot');
        bridge.reply({ requestId: command?.id ?? '', result: 'state-A' });
        await expect(snapshotPromise).resolves.toBe('state-A');
        // 现在 B 变成活跃（可见 poll）→ 下一个命令给 B
        const snapshot2 = bridge.snapshot(500);
        const pollB = bridge.poll(500, ['snapshot', 'guide', 'act'], { tabId: 'B', visible: true });
        const command2 = await pollB;
        bridge.reply({ requestId: command2?.id ?? '', result: 'state-B' });
        await expect(snapshot2).resolves.toBe('state-B');
    });

    it('cap.list / cap.call：只发给报了 cap 的页面；清单与调用结果按形状归一', async () => {
        const bridge = createPageA11yBridge();
        // 没报 cap 的 poll 不领能力命令（旧页面不会抢它不认识的命令）
        await expect(bridge.poll(10, ['snapshot', 'guide', 'act'])).resolves.toBeNull();

        const pollPromise = bridge.poll(1000, ['snapshot', 'guide', 'act', 'cap']);
        const capabilitiesPromise = bridge.capabilities(1000);
        const command = await pollPromise;
        expect(command?.method).toBe('cap.list');
        bridge.reply({
            requestId: command?.id ?? '',
            result: [
                {
                    name: 'diy2.where-am-i',
                    description: '读当前地址',
                    annotations: { readOnlyHint: true },
                    needsConfirm: false,
                },
                { name: 'diy2.open-settings', description: '打开设置页', needsConfirm: true },
                { name: 123 },
            ],
        });
        await expect(capabilitiesPromise).resolves.toEqual([
            {
                name: 'diy2.where-am-i',
                description: '读当前地址',
                annotations: { readOnlyHint: true },
                needsConfirm: false,
            },
            { name: 'diy2.open-settings', description: '打开设置页', needsConfirm: true },
        ]);

        const poll2 = bridge.poll(1000, ['snapshot', 'guide', 'act', 'cap']);
        const callPromise = bridge.callCapability({ name: 'diy2.open-settings', input: { section: 'model' } }, 1000);
        const command2 = await poll2;
        expect(command2?.method).toBe('cap.call');
        expect(command2?.params).toEqual({ name: 'diy2.open-settings', input: { section: 'model' } });
        bridge.reply({
            requestId: command2?.id ?? '',
            result: { status: 'denied', name: 'diy2.open-settings', error: '用户取消了确认，未执行' },
        });
        await expect(callPromise).resolves.toEqual({
            status: 'denied',
            name: 'diy2.open-settings',
            error: '用户取消了确认，未执行',
        });
    });

    it('页面回 error → 拒绝并带上原因；回包形状不对也要报', async () => {
        const bridge = createPageA11yBridge();
        const pollPromise = bridge.poll(1000, ['snapshot', 'guide', 'act']);
        const snapshotPromise = bridge.snapshot(1000);
        const command = await pollPromise;
        expect(bridge.reply({ requestId: command?.id ?? '', error: 'boom' })).toBe(true);
        await expect(snapshotPromise).rejects.toThrow('页面处理失败：boom');

        const poll2 = bridge.poll(1000, ['snapshot', 'guide', 'act']);
        const snapshot2 = bridge.snapshot(1000);
        const command2 = await poll2;
        bridge.reply({ requestId: command2?.id ?? '', result: 123 });
        await expect(snapshot2).rejects.toThrow('页面回包缺 snapshot');
    });
});

describe('createPageA11yBridge：能力确认超时', () => {
    it('没页面连 → 报「没有页面连着」；页面已送达但没回包 → 报「已送达但没回包（可能在等确认）」', async () => {
        const bridge = createPageA11yBridge();
        await expect(
            bridge.callCapability({ name: 'diy2.open-settings', input: { section: 'model' } }, 20),
        ).rejects.toThrow('页面能力「diy2.open-settings」没拿到结果：页面没有响应：没有页面连着页面桥');

        // 页面领走了命令、一直不回（用户在确认框前犹豫 / 执行卡住）
        const poll = bridge.poll(1000, ['cap'], { tabId: 'T', visible: true, focused: true });
        const call = bridge.callCapability({ name: 'diy2.open-settings' }, 30);
        const command = await poll;
        expect(command?.method).toBe('cap.call');
        await expect(call).rejects.toThrow(/没拿到结果：命令已送达页面但 .*没回包/);
    });
});

describe('createPageA11yBridge：可见性 / 焦点 / 诊断（批 8）', () => {
    const CAPS = ['snapshot', 'guide', 'act', 'cap'] as const;

    it('同一 tab 的新 poll 会把旧 waiter 结算掉（不留在池里）+ 刚变前台的新 poll 立刻领走排队命令', async () => {
        const bridge = createPageA11yBridge();
        const hidden = bridge.poll(5000, CAPS, { tabId: 'A', visible: false, focused: false });
        const snap = bridge.snapshot(500);
        const visible = bridge.poll(500, CAPS, { tabId: 'A', visible: true, focused: true });
        const command = await visible;
        expect(command?.method).toBe('a11y.snapshot');
        bridge.reply({ requestId: command?.id ?? '', result: 'now-visible' });
        await expect(snap).resolves.toBe('now-visible');
        await expect(hidden).resolves.toBeNull();
    });

    it('页面在后台（有连接但都不在前台）→ 超时报 page-hidden，不是笼统的「没响应」', async () => {
        const bridge = createPageA11yBridge();
        const hidden = bridge.poll(200, CAPS, { tabId: 'A', visible: false, focused: false });
        await expect(bridge.snapshot(30)).rejects.toThrow('页面没有响应：页面在后台');
        await expect(hidden).resolves.toBeNull();
        try {
            await bridge.snapshot(10);
        } catch (error) {
            expect((error as { cause?: { code?: string } }).cause?.code).toBe('page-bridge/page-hidden');
        }
    });

    it('两个窗口都 visible：focused 的那个领命令（不按「谁先 poll」猜）', async () => {
        const bridge = createPageA11yBridge();
        const pollA = bridge.poll(300, CAPS, { tabId: 'A', visible: true, focused: false });
        const pollB = bridge.poll(300, CAPS, { tabId: 'B', visible: true, focused: true });
        const snap = bridge.snapshot(300);
        const command = await pollB;
        expect(command?.method).toBe('a11y.snapshot');
        bridge.reply({ requestId: command?.id ?? '', result: 'from-B' });
        await expect(snap).resolves.toBe('from-B');
        await expect(pollA).resolves.toBeNull();
    });

    it('多个 tab 都报 focused（生产 4/4 全 true）：按最近用户交互 activeAgoMs 选活跃页，不是谁最近 poll', async () => {
        const bridge = createPageA11yBridge();
        // A 用户刚动过（activeAgoMs=1s）；B 虽然 poll 得更晚但 60s 没动过
        const pollA = bridge.poll(400, CAPS, { tabId: 'A', visible: true, focused: true, activeAgoMs: 1000 });
        const pollB = bridge.poll(400, CAPS, { tabId: 'B', visible: true, focused: true, activeAgoMs: 60_000 });
        const snap = bridge.snapshot(400);
        const command = await pollA;
        expect(command?.method).toBe('a11y.snapshot');
        const st = bridge.status();
        expect(st.activeTabId).toBe('A');
        expect(st.tabs.find((tab) => tab.tabId === 'A')?.lastActiveAgoMs).not.toBeNull();
        expect(st.tabs.find((tab) => tab.tabId === 'B')?.lastActiveAgoMs).not.toBeNull();
        bridge.reply({ requestId: command?.id ?? '', result: 'from-A' });
        await expect(snap).resolves.toBe('from-A');
        await expect(pollB).resolves.toBeNull();
    });

    it('已送达但没回包 → cause.code=page-bridge/no-reply（带被送达的 tab 与在途诊断）', async () => {
        const bridge = createPageA11yBridge();
        const poll = bridge.poll(1000, CAPS, { tabId: 'T', visible: true, focused: true });
        const snap = bridge.snapshot(30);
        const command = await poll;
        expect(command?.method).toBe('a11y.snapshot');
        const mid = bridge.status();
        expect(mid.activeTabId).toBe('T');
        expect(mid.inFlight.map((item) => item.method)).toEqual(['a11y.snapshot']);
        let caught: unknown;
        try {
            await snap;
        } catch (error) {
            caught = error;
        }
        expect(caught instanceof Error).toBe(true);
        expect((caught as Error).message).toMatch(/页面没有响应：命令已送达标签页 T，但 .*内没回包/);
        expect((caught as { cause?: { code?: string } }).cause?.code).toBe('page-bridge/no-reply');
    });

    it('前台页不支持所需能力（caps 没报 act）→ 超时报 capability-missing', async () => {
        const bridge = createPageA11yBridge();
        const poll = bridge.poll(200, ['snapshot'], { tabId: 'A', visible: true, focused: true });
        let caught: unknown;
        try {
            await bridge.act({ action: 'click', target: { agentId: 'x' } }, 30);
        } catch (error) {
            caught = error;
        }
        await expect(poll).resolves.toBeNull();
        expect((caught as Error).message).toMatch(/页面没有响应：前台页面不支持这条命令需要的能力（act）/);
        expect((caught as { cause?: { code?: string } }).cause?.code).toBe('page-bridge/capability-missing');
    });

    it('并发在途：两条命令同时交给页面，按各自的 requestId 先后回包都能解掉', async () => {
        const bridge = createPageA11yBridge();
        const pollA = bridge.poll(500, CAPS, { tabId: 'A', visible: true, focused: true });
        const snap = bridge.snapshot(500);
        const commandA = await pollA;

        const pollB = bridge.poll(500, CAPS, { tabId: 'A', visible: true, focused: true });
        const guide = bridge.guide({ text: '保存' }, 500);
        const commandB = await pollB;
        expect(commandB?.method).toBe('page.guide');

        // 后发的先回（eval / 等确认会这样）—— 两条都按 requestId 各自解掉
        bridge.reply({ requestId: commandB?.id ?? '', result: { found: true, matched: '保存' } });
        bridge.reply({ requestId: commandA?.id ?? '', result: 'snapshot-text' });
        await expect(guide).resolves.toEqual({ found: true, matched: '保存' });
        await expect(snap).resolves.toBe('snapshot-text');
        expect(bridge.status().inFlight).toEqual([]);
    });
});

describe('createPageA11yBridge：page.eval（opt-in）', () => {
    it('只发给自报 eval 能力的页面；下发 code / timeoutMs / maxResultChars，回包归一成 PageEvalResult', async () => {
        const bridge = createPageA11yBridge();
        const pollPromise = bridge.poll(1000, ['snapshot', 'eval']);
        const evalPromise = bridge.evalPage({ code: 'return document.title' }, 2000);
        const command = await pollPromise;
        expect(command?.method).toBe('page.eval');
        expect(command?.params).toEqual({
            code: 'return document.title',
            timeoutMs: 2000,
            maxResultChars: 16_000,
        });
        expect(
            bridge.reply({
                requestId: command?.id ?? '',
                result: {
                    ok: true,
                    value: 'diy2',
                    durationMs: 12,
                    logs: ['[log] hi', 42],
                },
            }),
        ).toBe(true);
        await expect(evalPromise).resolves.toEqual({
            ok: true,
            value: 'diy2',
            durationMs: 12,
            logs: ['[log] hi'],
        });
    });

    it('用户取消 / 超时标记原样回传；回包形状不对报错', async () => {
        const bridge = createPageA11yBridge();
        const pollPromise = bridge.poll(1000, ['eval']);
        const evalPromise = bridge.evalPage({ code: 'return 1' }, 1000);
        const command = await pollPromise;
        bridge.reply({
            requestId: command?.id ?? '',
            result: { ok: false, denied: true, timedOut: true, error: '用户取消了确认，未执行' },
        });
        await expect(evalPromise).resolves.toEqual({
            ok: false,
            denied: true,
            timedOut: true,
            error: '用户取消了确认，未执行',
        });

        const poll2 = bridge.poll(1000, ['eval']);
        const eval2 = bridge.evalPage({ code: 'return 2' }, 1000);
        const command2 = await poll2;
        bridge.reply({ requestId: command2?.id ?? '', result: { nope: true } });
        await expect(eval2).rejects.toThrow('页面回包缺 eval 结果');
    });

    it('脚本超字符上限 → 直接拒（不发命令）', async () => {
        const bridge = createPageA11yBridge();
        await expect(bridge.evalPage({ code: 'x'.repeat(16_001) }, 1000)).rejects.toThrow(/脚本过长/);
    });

    it('页面开关关着（最近一次可见 poll 没报 eval）→ 快速报「开关未开启」，不等超时', async () => {
        const bridge = createPageA11yBridge();
        // 没报 eval 的页领不到 page.eval；它同时也把「最近可见 caps」置成不含 eval
        const noEval = await bridge.poll(20, ['snapshot', 'guide', 'act', 'cap']);
        expect(noEval).toBeNull();
        const startedAt = Date.now();
        await expect(bridge.evalPage({ code: 'return 1' }, 1000)).rejects.toThrow('页面 page.eval 开关未开启');
        expect(Date.now() - startedAt).toBeLessThan(200);
    });
});
