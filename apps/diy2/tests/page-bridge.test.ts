// page-bridge.test.ts —— 服务端「页面可访问性桥」（长轮询取请求 / 回谱快照）。

import { describe, expect, it } from 'vitest';

import { createPageA11yBridge } from '../server/page-bridge';

describe('createPageA11yBridge', () => {
    it('poll 拿到 requestId → reply 解掉 snapshot；重复 reply 返回 false', async () => {
        const bridge = createPageA11yBridge();
        const pollPromise = bridge.poll(1000);
        const snapshotPromise = bridge.snapshot(1000);
        const requestId = await pollPromise;
        expect(requestId).toBeTruthy();
        expect(bridge.reply({ requestId: requestId ?? '', snapshot: '- main:\n  - button "开始迁移"' })).toBe(true);
        await expect(snapshotPromise).resolves.toBe('- main:\n  - button "开始迁移"');
        expect(bridge.reply({ requestId: requestId ?? '', snapshot: 'x' })).toBe(false);
    });

    it('页面先挂着 poll → 服务端 snapshot 一来就回给它（不排队）', async () => {
        const bridge = createPageA11yBridge();
        const pollPromise = bridge.poll(1000);
        const snapshotPromise = bridge.snapshot(1000);
        const requestId = await pollPromise;
        expect(typeof requestId).toBe('string');
        bridge.reply({ requestId: requestId ?? '', snapshot: 'ok' });
        await expect(snapshotPromise).resolves.toBe('ok');
    });

    it('没有页面：snapshot 超时报错；poll 超时返回 null', async () => {
        const bridge = createPageA11yBridge();
        await expect(bridge.snapshot(30)).rejects.toThrow('页面没有响应');
        await expect(bridge.poll(10)).resolves.toBeNull();
    });

    it('页面回 error → snapshot 拒绝并带上原因', async () => {
        const bridge = createPageA11yBridge();
        const pollPromise = bridge.poll(1000);
        const snapshotPromise = bridge.snapshot(1000);
        const requestId = await pollPromise;
        expect(bridge.reply({ requestId: requestId ?? '', error: 'boom' })).toBe(true);
        await expect(snapshotPromise).rejects.toThrow('页面算快照失败：boom');
    });
});
