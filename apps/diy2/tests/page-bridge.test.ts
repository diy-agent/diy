// page-bridge.test.ts —— 服务端「页面桥」（长轮询下发页面命令 / 回收结果）。

import { describe, expect, it } from 'vitest';

import { createPageA11yBridge } from '../server/page-bridge';

describe('createPageA11yBridge', () => {
    it('snapshot：poll 领到 a11y.snapshot 命令 → reply result 解掉快照；重复 reply 返回 false', async () => {
        const bridge = createPageA11yBridge();
        const pollPromise = bridge.poll(1000, ['snapshot', 'guide', 'act']);
        const snapshotPromise = bridge.snapshot(1000);
        const command = await pollPromise;
        expect(command?.method).toBe('a11y.snapshot');
        expect(bridge.reply({ requestId: command?.id ?? '', result: '- main:\n  - button "开始迁移"' })).toBe(true);
        await expect(snapshotPromise).resolves.toBe('- main:\n  - button "开始迁移"');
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
                steps: [
                    { text: '开始迁移', note: '第 1 步' },
                    { text: '看详情' },
                ],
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

    it('guide 回 found:false 原样返回', async () => {
        const bridge = createPageA11yBridge();
        const pollPromise = bridge.poll(1000, ['snapshot', 'guide', 'act']);
        const guidePromise = bridge.guide({ text: '不存在的按钮' }, 1000);
        const command = await pollPromise;
        bridge.reply({ requestId: command?.id ?? '', result: { found: false } });
        await expect(guidePromise).resolves.toEqual({ found: false });
    });

    it('act：click / scroll 参数透传，回包转成 { ok, matched?, error? }', async () => {
        const bridge = createPageA11yBridge();
        const poll1 = bridge.poll(1000, ['snapshot', 'guide', 'act']);
        const act1 = bridge.act({ action: 'click', text: '展开' }, 1000);
        const command1 = await poll1;
        expect(command1?.method).toBe('page.act');
        expect(command1?.params).toEqual({ action: 'click', text: '展开' });
        bridge.reply({ requestId: command1?.id ?? '', result: { ok: true, matched: '展开' } });
        await expect(act1).resolves.toEqual({ ok: true, matched: '展开' });

        const poll2 = bridge.poll(1000, ['snapshot', 'guide', 'act']);
        const act2 = bridge.act({ action: 'scroll', to: 'bottom' }, 1000);
        const command2 = await poll2;
        expect(command2?.params).toEqual({ action: 'scroll', to: 'bottom' });
        bridge.reply({ requestId: command2?.id ?? '', result: { ok: false, error: '找不到' } });
        await expect(act2).resolves.toEqual({ ok: false, error: '找不到' });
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
        const actPromise = bridge.act({ action: 'click', text: '展开' }, 500);
        // 旧页面 30ms 超时拿不到命令
        await expect(oldPoll).resolves.toBeNull();
        // 新页面来领（带 act）→ 立刻拿到
        const newPoll = bridge.poll(500, ['snapshot', 'guide', 'act']);
        const command = await newPoll;
        expect(command?.method).toBe('page.act');
        bridge.reply({ requestId: command?.id ?? '', result: { ok: true, matched: '展开' } });
        await expect(actPromise).resolves.toEqual({ ok: true, matched: '展开' });
    });

    it('caps 路由：没有 caps 的 poll 不领任何命令', async () => {
        const bridge = createPageA11yBridge();
        await expect(bridge.poll(10)).resolves.toBeNull();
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
