// flows.test.ts —— flow 模板 / 批次类型的存储与 CRUD（`<home>/flows.json`，批 22）。
//
// 锁：默认示范配置（dev / bug / chat + 两个模板）；文件不存在 → 写默认并读回；
// 新建 / 编辑 / 删除 / 恢复默认；内置保护（类型不可删、示范模板可改不可删）；
// 被类型引用的模板不可删；steps 校验。

import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { defaultFlowsConfig } from '@diy-agent/protocol';

import { FLOWS_FILE, readFlows, removeFlow, removeType, resetFlow, saveFlow, saveType } from '../src/flows';

describe('flows 存储与 CRUD', () => {
    let home: string;

    beforeEach(async () => {
        home = await mkdtemp(join(tmpdir(), 'flows-test-'));
    });

    afterEach(async () => {
        await rm(home, { recursive: true, force: true });
    });

    it('空目录：读 = 默认示范配置，并落盘 flows.json；再读同一份', async () => {
        const first = await readFlows(home);
        expect(first).toEqual(defaultFlowsConfig());
        expect(first.types.map((type) => type.id)).toEqual(['dev', 'bug', 'chat']);
        expect(first.types.find((type) => type.id === 'chat')?.flowId).toBeNull();
        const raw = JSON.parse(await readFile(join(home, FLOWS_FILE), 'utf8')) as unknown;
        expect(raw).toEqual(first);
        expect(await readFlows(home)).toEqual(first);
    });

    it('saveFlow：新建自定义模板（生成 flow-xxxxxx）；编辑示范模板保留 builtin；step 校验', async () => {
        const created = await saveFlow(home, {
            name: ' 金融研究 ',
            scope: 'dev',
            steps: [
                { id: 'collect', title: '收集' },
                { id: 'analyze', title: '分析', hint: '写清依据' },
            ],
        });
        expect(created.flow.id).toMatch(/^flow-[0-9a-f]{6}$/);
        expect(created.flow.name).toBe('金融研究');
        expect(created.flow.builtin).toBeUndefined();
        expect(created.flow.steps[1]).toEqual({ id: 'analyze', title: '分析', hint: '写清依据' });

        const edited = await saveFlow(home, {
            id: 'dev',
            name: '需求开发（改）',
            scope: 'dev',
            steps: [{ id: 'dev', title: '开发' }],
        });
        expect(edited.flow.builtin).toBe(true);
        expect(edited.config.flows.find((flow) => flow.id === 'dev')?.steps).toHaveLength(1);

        await expect(saveFlow(home, { name: '', scope: 'dev', steps: [] })).rejects.toThrow('模板名称不能为空');
        await expect(saveFlow(home, { name: 'X', scope: 'nope', steps: [] })).rejects.toThrow('scope 不存在');
        await expect(saveFlow(home, { name: 'X', scope: 'dev', steps: [] })).rejects.toThrow('至少要有一个步骤');
        await expect(
            saveFlow(home, {
                name: 'X',
                scope: 'dev',
                steps: [
                    { id: 'a', title: 'A' },
                    { id: 'a', title: 'B' },
                ],
            }),
        ).rejects.toThrow('步骤 id 重复');
    });

    it('removeFlow：内置不可删；被类型引用的拒掉；未引用的自定义可删', async () => {
        await expect(removeFlow(home, 'dev')).rejects.toThrow('内置示范 flow 模板不可删除');
        const custom = await saveFlow(home, { name: '自定义', scope: 'dev', steps: [{ id: 's1', title: '第一步' }] });
        const bound = await saveType(home, { name: '自定义类型', flowId: custom.flow.id });
        expect(bound.type.flowId).toBe(custom.flow.id);
        await expect(removeFlow(home, custom.flow.id)).rejects.toThrow('引用');
        await saveType(home, { id: bound.type.id, name: '自定义类型', flowId: null });
        const next = await removeFlow(home, custom.flow.id);
        expect(next.flows.some((flow) => flow.id === custom.flow.id)).toBe(false);
        await expect(removeFlow(home, 'nope')).rejects.toThrow('没有这个 flow 模板');
    });

    it('resetFlow：内置示范模板恢复默认；自定义拒绝', async () => {
        await saveFlow(home, { id: 'bug', name: '改了', scope: 'dev', steps: [{ id: 'x', title: 'X' }] });
        const next = await resetFlow(home, 'bug');
        expect(next.flows.find((flow) => flow.id === 'bug')).toEqual(defaultFlowsConfig().flows[1]);
        await expect(resetFlow(home, 'custom')).rejects.toThrow('只有内置示范 flow 模板可以恢复默认');
    });

    it('saveType：新建自定义类型 / 改绑 flow / 内置保护；flowId 校验', async () => {
        const created = await saveType(home, { name: '金融分析', flowId: null });
        expect(created.type.id).toMatch(/^type-[0-9a-f]{6}$/);
        expect(created.type.flowId).toBeNull();
        const edited = await saveType(home, { id: 'chat', name: '闲聊', flowId: 'dev' });
        expect(edited.type.builtin).toBe(true);
        expect(edited.type.flowId).toBe('dev');
        await expect(saveType(home, { name: 'X', flowId: 'missing' })).rejects.toThrow('flow 模板不存在');
        await expect(removeType(home, 'dev')).rejects.toThrow('内置批次类型不可删除');
        const next = await removeType(home, created.type.id);
        expect(next.types.some((type) => type.id === created.type.id)).toBe(false);
    });
});
