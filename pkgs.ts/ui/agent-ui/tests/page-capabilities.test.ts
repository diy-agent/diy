// page-capabilities.test.ts —— 页面侧 CapabilityRegistry（批 21）：defineTool 形状 / confirm 闸门 / 调用语义。

import { describe, expect, it } from 'vitest';

import { createCapabilityRegistry, defineTool } from '@diy-agent/agent-ui';

describe('page-capabilities：registry', () => {
    it('defineTool 校验能力名与说明', () => {
        expect(() => defineTool({ name: 'Bad Name', description: 'x', execute: () => null })).toThrow('页面能力名不合法');
        expect(() => defineTool({ name: 'diy2.ok', description: '   ', execute: () => null })).toThrow('缺 description');
    });

    it('list 报出注解与要不要确认：readOnlyHint 不需要确认，其余默认要', () => {
        const registry = createCapabilityRegistry();
        registry.register(
            defineTool({
                name: 'diy2.where-am-i',
                description: '读当前地址',
                annotations: { readOnlyHint: true },
                execute: () => ({ path: '/settings/model' }),
            }),
        );
        registry.register(
            defineTool({
                name: 'diy2.open-settings',
                description: '打开设置页',
                inputSchema: { type: 'object', properties: { section: { type: 'string' } } },
                execute: () => null,
            }),
        );
        registry.register(
            defineTool({
                name: 'diy2.forced-confirm',
                description: '只读但显式要求确认',
                confirm: true,
                annotations: { readOnlyHint: true },
                execute: () => null,
            }),
        );

        const list = registry.list();
        expect(list.map((item) => [item.name, item.needsConfirm])).toEqual([
            ['diy2.where-am-i', false],
            ['diy2.open-settings', true],
            ['diy2.forced-confirm', true],
        ]);
        expect(list[1]?.inputSchema).toEqual({ type: 'object', properties: { section: { type: 'string' } } });
        expect(list[0]?.annotations).toEqual({ readOnlyHint: true });
    });

    it('call：只读直接执行；非只读先回 confirm-required，confirmed 后才执行', async () => {
        const registry = createCapabilityRegistry();
        let executed = 0;
        registry.register(
            defineTool({
                name: 'diy2.open-settings',
                description: '打开设置页',
                execute: (input) => {
                    executed += 1;
                    return { opened: (input as { section?: string }).section };
                },
            }),
        );

        const first = await registry.call('diy2.open-settings', { section: 'model' });
        expect(first.status).toBe('confirm-required');
        expect(first.prompt).toContain('diy2.open-settings');
        expect(executed).toBe(0);

        const confirmed = await registry.call('diy2.open-settings', { section: 'model' }, { confirmed: true });
        expect(confirmed).toEqual({ status: 'ok', name: 'diy2.open-settings', result: { opened: 'model' } });
        expect(executed).toBe(1);
    });

    it('call：未知能力 / execute 抛错都回 error，不外抛', async () => {
        const registry = createCapabilityRegistry();
        registry.register(
            defineTool({
                name: 'diy2.boom',
                description: '会炸的能力',
                annotations: { readOnlyHint: true },
                execute: () => {
                    throw new Error('炸了');
                },
            }),
        );

        await expect(registry.call('diy2.missing', {})).resolves.toMatchObject({
            status: 'error',
            name: 'diy2.missing',
            error: expect.stringContaining('没有叫「diy2.missing」'),
        });
        await expect(registry.call('diy2.boom', {})).resolves.toEqual({
            status: 'error',
            name: 'diy2.boom',
            error: '炸了',
        });
    });
});
