// flows.test.ts —— 工作形式 / 工作流的目录真源存储与 CRUD（`<home>/flow/`，批 24）。
//
// 锁：默认目录（workForms dev + flows dev/bug）；首次读把旧 flows.json 拆成目录（留 .bak）；
// 写入（保存 / 改 formId / 归档不可删 / 恢复默认）；steps 校验；旧配置解析。

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { defaultFlowCatalog, parseLegacyFlowsConfig } from '@diy-agent/protocol';

import {
    archiveFlow,
    LEGACY_FLOWS_FILE,
    readFlowCatalog,
    removeWorkForm,
    resetFlow,
    saveFlow,
    saveWorkForm,
    unarchiveFlow,
    writeFlowCatalog,
} from '../src/flows';

describe('flow 目录真源与 CRUD', () => {
    let home: string;

    beforeEach(async () => {
        home = await mkdtemp(join(tmpdir(), 'flows-test-'));
    });

    afterEach(async () => {
        await rm(home, { recursive: true, force: true });
    });

    it('空目录：读 = 默认示范目录，并落盘 flow/index.json + specs', async () => {
        const { catalog, migrated } = await readFlowCatalog(home);
        expect(catalog).toEqual(defaultFlowCatalog());
        expect(migrated).toBe(false);
        const index = JSON.parse(await readFile(join(home, 'flow/index.json'), 'utf8')) as {
            workForms: Array<{ id: string }>;
            flows: string[];
        };
        expect(index.workForms.map((form) => form.id)).toEqual(['dev']);
        expect(index.flows).toEqual(['dev', 'bug']);
        const dev = JSON.parse(await readFile(join(home, 'flow/specs/dev/flow.json'), 'utf8')) as { formId: string };
        expect(dev.formId).toBe('dev');
        const again = await readFlowCatalog(home);
        expect(again.catalog).toEqual(catalog);
    });

    it('首次读到旧 flows.json：拆成目录 + 留 flows.json.bak（scopes→workForms、scope→formId）', async () => {
        const legacy = {
            scopes: [{ id: 'dev', name: '开发' }],
            types: [
                { id: 'dev', name: '需求开发', flowId: 'dev', builtin: true },
                { id: 'chat', name: '普通聊天', flowId: null, builtin: true },
            ],
            flows: [{ id: 'dev', name: '需求开发', scope: 'dev', builtin: true, steps: [{ id: 'a', title: 'A' }] }],
        };
        await writeFile(join(home, LEGACY_FLOWS_FILE), JSON.stringify(legacy), 'utf8');
        const { catalog, migrated } = await readFlowCatalog(home);
        expect(migrated).toBe(true);
        expect(catalog.workForms).toEqual([{ id: 'dev', name: '开发' }]);
        expect(catalog.flows[0]?.formId).toBe('dev');
        expect(JSON.parse(await readFile(join(home, `${LEGACY_FLOWS_FILE}.bak`), 'utf8'))).toEqual(legacy);
    });

    it('parseLegacyFlowsConfig：读旧形状（types 里悬空 flowId 归一成 null）', () => {
        const parsed = parseLegacyFlowsConfig({
            scopes: [{ id: 'dev', name: '开发' }],
            types: [{ id: 't1', name: 'T', flowId: 'missing' }],
            flows: [],
        });
        expect(parsed?.types[0]?.flowId).toBeNull();
        expect(parseLegacyFlowsConfig({ nope: true })).toBeUndefined();
    });

    it('saveFlow：新建 / 编辑保留 builtin+archived；step 校验；formId 校验', async () => {
        const created = await saveFlow(home, {
            name: ' 金融研究 ',
            formId: 'dev',
            steps: [
                { id: 'collect', title: '收集' },
                { id: 'analyze', title: '分析', hint: '写清依据' },
            ],
        });
        expect(created.flow.id).toMatch(/^flow-[0-9a-f]{6}$/);
        expect(created.flow.name).toBe('金融研究');
        expect(created.flow.builtin).toBeUndefined();
        expect(created.flow.steps[1]).toEqual({ id: 'analyze', title: '分析', hint: '写清依据' });

        await archiveFlow(home, 'dev');
        const edited = await saveFlow(home, { id: 'dev', name: '需求开发（改）', formId: 'dev', steps: [{ id: 'dev', title: '开发' }] });
        expect(edited.flow.builtin).toBe(true);
        expect(edited.flow.archived).toBe(true);
        expect(edited.catalog.flows.find((flow) => flow.id === 'dev')?.steps).toHaveLength(1);

        await expect(saveFlow(home, { name: '', formId: 'dev', steps: [] })).rejects.toThrow('模板名称不能为空');
        await expect(saveFlow(home, { name: 'X', formId: 'nope', steps: [] })).rejects.toThrow('工作形式不存在');
        await expect(saveFlow(home, { name: 'X', formId: 'dev', steps: [] })).rejects.toThrow('至少要有一个步骤');
        await expect(
            saveFlow(home, {
                name: 'X',
                formId: 'dev',
                steps: [
                    { id: 'a', title: 'A' },
                    { id: 'a', title: 'B' },
                ],
            }),
        ).rejects.toThrow('步骤 id 重复');
    });

    it('归档不可删：archiveFlow / unarchiveFlow 不删定义；resetFlow 内置恢复默认、自定义拒', async () => {
        const archived = await archiveFlow(home, 'bug');
        expect(archived.flows.find((flow) => flow.id === 'bug')?.archived).toBe(true);
        expect(archived.flows.some((flow) => flow.id === 'bug')).toBe(true);
        const restored = await unarchiveFlow(home, 'bug');
        expect(restored.flows.find((flow) => flow.id === 'bug')?.archived).toBeUndefined();

        await saveFlow(home, { id: 'bug', name: '改了', formId: 'dev', steps: [{ id: 'x', title: 'X' }] });
        const next = await resetFlow(home, 'bug');
        expect(next.flows.find((flow) => flow.id === 'bug')?.steps).toEqual(defaultFlowCatalog().flows[1]?.steps);
        await expect(resetFlow(home, 'custom')).rejects.toThrow('只有内置示范 flow 模板可以恢复默认');
    });

    it('工作形式：新建 / 改名 / 删除（有 flow 引用拒；至少留一个）；writeFlowCatalog 校验', async () => {
        const created = await saveWorkForm(home, { name: '金融' });
        expect(created.workForm.id).toMatch(/^form-[0-9a-f]{6}$/);
        const moved = await saveFlow(home, { name: '投研', formId: created.workForm.id, steps: [{ id: 's1', title: '第一步' }] });
        await expect(removeWorkForm(home, created.workForm.id)).rejects.toThrow('还有工作流');
        await archiveFlow(home, moved.flow.id);
        // 归档流仍算引用（不可删形式）
        await expect(removeWorkForm(home, created.workForm.id)).rejects.toThrow('还有工作流');
        const fresh = await saveWorkForm(home, { id: created.workForm.id, name: '金融（改）' });
        expect(fresh.catalog.workForms.find((form) => form.id === created.workForm.id)?.name).toBe('金融（改）');
        await expect(writeFlowCatalog(home, { workForms: [], flows: [] })).rejects.toThrow('至少保留一个工作形式');
    });
});
