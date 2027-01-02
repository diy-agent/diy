// flows.test.ts —— 工作流 / 工作规范的目录真源存储与 CRUD（`<home>/flow/`，批 24 v3；2027-01-02 YAML 化）。
//
// 锁：默认目录（specs 默认规范 + 一条「普通工作」flow + type）；flow / spec 存 yaml；
// 旧 flow.json / spec.json 自动转存 yaml（旧文件留 .bak）；旧 flows.json / v2 目录自动迁移；
// desc / types 读写；写入（保存 / 规范 CRUD / 归档不可删 / 恢复默认 / 校验）；审批挡设置；源码视图。

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { defaultFlowCatalog, parseLegacyFlowsConfig } from '@diy-agent/protocol';

import {
    archiveFlow,
    LEGACY_FLOWS_FILE,
    readFlowCatalog,
    readFlowSettings,
    readFlowSource,
    removeWorkSpec,
    resetFlow,
    resetWorkSpec,
    saveFlow,
    saveFlowSettings,
    saveWorkSpec,
    unarchiveFlow,
    writeFlowCatalog,
} from '../src/flows';

describe('flow / 规范目录真源与 CRUD', () => {
    let home: string;

    beforeEach(async () => {
        home = await mkdtemp(join(tmpdir(), 'flows-test-'));
    });

    afterEach(async () => {
        await rm(home, { recursive: true, force: true });
    });

    it('空目录：读 = 默认示范目录（只有一条「普通工作」），并落盘 index / flow.yaml / spec.yaml', async () => {
        const { catalog, migrated } = await readFlowCatalog(home);
        expect(catalog).toEqual(defaultFlowCatalog());
        expect(migrated).toBe(false);
        expect(catalog.specs[0]?.types).toEqual([{ id: 'normal', name: '普通工作', flowId: 'normal' }]);
        expect(catalog.flows).toHaveLength(1);
        expect(catalog.flows[0]?.id).toBe('normal');
        expect(catalog.flows[0]?.desc).toContain('普通工作');
        expect(catalog.flows[0]?.steps.map((step) => step.title)).toEqual(['接单', '做事', '收尾']);
        const index = JSON.parse(await readFile(join(home, 'flow/index.json'), 'utf8')) as {
            flows: string[];
            specs: string[];
        };
        expect(index).toEqual({ flows: ['normal'], specs: ['default'] });
        const flowText = await readFile(join(home, 'flow/flows/normal/flow.yaml'), 'utf8');
        expect(flowText).toContain('name: 普通工作');
        expect(flowText).toContain('desc:');
        expect(flowText).toContain('title: 接单');
        const specText = await readFile(join(home, 'flow/specs/default/spec.yaml'), 'utf8');
        expect(specText).toContain('types:');
        expect(specText).toContain('flowId: normal');
        const again = await readFlowCatalog(home);
        expect(again.catalog).toEqual(catalog);
    });

    it('旧同目录 flow.json / spec.json：读到自动转存 yaml，旧文件改名 .bak 保留', async () => {
        await mkdir(join(home, 'flow/flows/dev'), { recursive: true });
        await mkdir(join(home, 'flow/specs/default'), { recursive: true });
        await writeFile(join(home, 'flow/index.json'), JSON.stringify({ flows: ['dev'], specs: ['default'] }), 'utf8');
        const oldFlow = {
            id: 'dev',
            name: 'WorkItem开发',
            builtin: true,
            steps: [{ id: 'dev', title: '开发' }],
        };
        const oldSpec = { id: 'default', name: '默认规范', builtin: true, flows: ['dev'] };
        await writeFile(join(home, 'flow/flows/dev/flow.json'), JSON.stringify(oldFlow), 'utf8');
        await writeFile(join(home, 'flow/specs/default/spec.json'), JSON.stringify(oldSpec), 'utf8');

        const { catalog, migrated } = await readFlowCatalog(home);
        expect(migrated).toBe(true);
        expect(catalog.flows[0]).toMatchObject({ id: 'dev', name: 'WorkItem开发', builtin: true });
        expect(catalog.specs[0]).toMatchObject({ id: 'default', name: '默认规范', flows: ['dev'] });

        // yaml 落盘、旧 json 已转为 .bak（内容保留）
        expect(await readFile(join(home, 'flow/flows/dev/flow.yaml'), 'utf8')).toContain('name: WorkItem开发');
        expect(await readFile(join(home, 'flow/specs/default/spec.yaml'), 'utf8')).toContain('flows:');
        expect(JSON.parse(await readFile(join(home, 'flow/flows/dev/flow.json.bak'), 'utf8'))).toEqual(oldFlow);
        expect(JSON.parse(await readFile(join(home, 'flow/specs/default/spec.json.bak'), 'utf8'))).toEqual(oldSpec);
        await expect(readFile(join(home, 'flow/flows/dev/flow.json'), 'utf8')).rejects.toThrow();
    });

    it('首次读到旧 flows.json：拆成目录 + 留 flows.json.bak（scopes→specs）', async () => {
        const legacy = {
            scopes: [{ id: 'dev', name: '开发' }],
            types: [
                { id: 'dev', name: 'WorkItem开发', flowId: 'dev', builtin: true },
                { id: 'chat', name: '普通聊天', flowId: null, builtin: true },
            ],
            flows: [{ id: 'dev', name: 'WorkItem开发', scope: 'dev', builtin: true, steps: [{ id: 'a', title: 'A' }] }],
        };
        await writeFile(join(home, LEGACY_FLOWS_FILE), JSON.stringify(legacy), 'utf8');
        const { catalog, migrated } = await readFlowCatalog(home);
        expect(migrated).toBe(true);
        expect(catalog.specs).toEqual([{ id: 'dev', name: '开发', flows: ['dev'] }]);
        expect(catalog.flows[0]?.name).toBe('WorkItem开发');
        expect(JSON.parse(await readFile(join(home, `${LEGACY_FLOWS_FILE}.bak`), 'utf8'))).toEqual(legacy);
    });

    it('v2 旧目录布局（workForms + specs/<flowId>/flow.json 带 formId）自动转 v3', async () => {
        await mkdir(join(home, 'flow/specs/dev'), { recursive: true });
        await writeFile(
            join(home, 'flow/index.json'),
            JSON.stringify({ workForms: [{ id: 'dev', name: '开发' }], flows: ['dev'] }),
            'utf8',
        );
        await writeFile(
            join(home, 'flow/specs/dev/flow.json'),
            JSON.stringify({ id: 'dev', name: 'WorkItem开发', formId: 'dev', builtin: true, steps: [{ id: 'a', title: 'A' }] }),
            'utf8',
        );
        const { catalog, migrated } = await readFlowCatalog(home);
        expect(migrated).toBe(true);
        expect(catalog.specs).toEqual([{ id: 'dev', name: '开发', flows: ['dev'] }]);
        expect(catalog.flows[0]).toMatchObject({ id: 'dev', name: 'WorkItem开发' });
        expect((catalog.flows[0] as unknown as Record<string, unknown>)['formId']).toBeUndefined();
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

    it('saveFlow：新建 / 编辑保留 builtin+archived；desc 读写（缺省沿用、空串清掉）；step 校验', async () => {
        const created = await saveFlow(home, {
            name: ' 金融研究 ',
            desc: ' 先看 /skill:research-index，再按步骤走 ',
            steps: [
                { id: 'collect', title: '收集' },
                { id: 'analyze', title: '分析', hint: '写清依据' },
            ],
        });
        expect(created.flow.id).toMatch(/^flow-[0-9a-f]{6}$/);
        expect(created.flow.name).toBe('金融研究');
        expect(created.flow.desc).toBe('先看 /skill:research-index，再按步骤走');
        expect(created.flow.builtin).toBeUndefined();
        expect(created.flow.steps[1]).toEqual({ id: 'analyze', title: '分析', hint: '写清依据' });
        // 落 yaml（含 desc）
        const yaml = await readFile(join(home, `flow/flows/${created.flow.id}/flow.yaml`), 'utf8');
        expect(yaml).toContain('desc: 先看 /skill:research-index，再按步骤走');

        // 编辑不带 desc → 沿用已有 desc
        const renamed = await saveFlow(home, {
            id: created.flow.id,
            name: '金融研究（改）',
            steps: [{ id: 'collect', title: '收集' }],
        });
        expect(renamed.flow.desc).toBe('先看 /skill:research-index，再按步骤走');
        // 空串 → 清掉 desc
        const cleared = await saveFlow(home, { id: created.flow.id, name: '金融研究', desc: '', steps: [{ id: 'a', title: 'A' }] });
        expect(cleared.flow.desc).toBeUndefined();

        await archiveFlow(home, 'normal');
        const edited = await saveFlow(home, { id: 'normal', name: '普通工作（改）', steps: [{ id: 'accept', title: '接单' }] });
        expect(edited.flow.builtin).toBe(true);
        expect(edited.flow.archived).toBe(true);
        expect(edited.catalog.flows.find((flow) => flow.id === 'normal')?.steps).toHaveLength(1);

        await expect(saveFlow(home, { name: '', steps: [] })).rejects.toThrow('模板名称不能为空');
        await expect(saveFlow(home, { name: 'X', steps: [] })).rejects.toThrow('至少要有一个步骤');
        await expect(
            saveFlow(home, {
                name: 'X',
                steps: [
                    { id: 'a', title: 'A' },
                    { id: 'a', title: 'B' },
                ],
            }),
        ).rejects.toThrow('步骤 id 重复');
    });

    it('归档不可删：archiveFlow / unarchiveFlow 不删定义；resetFlow 内置恢复默认、自定义拒', async () => {
        const archived = await archiveFlow(home, 'normal');
        expect(archived.flows.find((flow) => flow.id === 'normal')?.archived).toBe(true);
        expect(archived.flows.length).toBe(1);
        const restored = await unarchiveFlow(home, 'normal');
        expect(restored.flows.find((flow) => flow.id === 'normal')?.archived).toBeUndefined();

        await saveFlow(home, { id: 'normal', name: '改了', desc: '临时', steps: [{ id: 'x', title: 'X' }] });
        const next = await resetFlow(home, 'normal');
        expect(next.flows.find((flow) => flow.id === 'normal')?.steps).toEqual(defaultFlowCatalog().flows[0]?.steps);
        expect(next.flows.find((flow) => flow.id === 'normal')?.desc).toBe(defaultFlowCatalog().flows[0]?.desc);
        await expect(resetFlow(home, 'custom')).rejects.toThrow('只有内置示范 flow 模板可以恢复默认');
    });

    it('工作规范：新建 / 改名 / 删除（内置默认拒、至少一个）；types 读写与校验；引用未知 flow 拒', async () => {
        const created = await saveWorkSpec(home, {
            name: '金融',
            flows: ['normal'],
            types: [
                { id: 'daily', name: '日常', flowId: 'normal' },
                { id: 'monthly', name: '月度', flowId: 'normal' },
            ],
        });
        expect(created.spec.id).toMatch(/^spec-[0-9a-f]{6}$/);
        expect(created.spec.flows).toEqual(['normal']);
        // 两个 type 可指同一条 flow
        expect(created.spec.types).toEqual([
            { id: 'daily', name: '日常', flowId: 'normal' },
            { id: 'monthly', name: '月度', flowId: 'normal' },
        ]);

        // 改名不带 types → 沿用已有 types
        const renamed = await saveWorkSpec(home, { id: created.spec.id, name: '金融（改）', flows: ['normal'] });
        expect(renamed.spec.name).toBe('金融（改）');
        expect(renamed.spec.types).toHaveLength(2);

        // type 引用规范外的 flow → 拒
        await expect(
            saveWorkSpec(home, {
                name: 'X',
                flows: ['normal'],
                types: [{ id: 'bad', name: 'Bad', flowId: 'missing' }],
            }),
        ).rejects.toThrow('工作流不在本规范里');
        await expect(
            saveWorkSpec(home, {
                name: 'X',
                flows: ['normal'],
                types: [{ id: 'bad', name: 'Bad', flowId: 'other' }],
            }),
        ).rejects.toThrow('工作流不在本规范里');

        await expect(saveWorkSpec(home, { name: 'X', flows: ['missing'] })).rejects.toThrow('工作流不存在');
        await expect(saveWorkSpec(home, { name: 'X', flows: [] })).rejects.toThrow('至少要包含一条工作流');

        await expect(removeWorkSpec(home, 'default')).rejects.toThrow('内置默认规范不能删除');
        const afterRemove = await removeWorkSpec(home, created.spec.id);
        expect(afterRemove.specs.some((spec) => spec.id === created.spec.id)).toBe(false);

        const reset = await resetWorkSpec(home, 'default');
        expect(reset.specs.find((spec) => spec.id === 'default')?.flows).toEqual(['normal']);
        expect(reset.specs.find((spec) => spec.id === 'default')?.types).toEqual([
            { id: 'normal', name: '普通工作', flowId: 'normal' },
        ]);

        await expect(writeFlowCatalog(home, { specs: [], flows: [] })).rejects.toThrow('至少保留一个工作规范');
        await expect(
            writeFlowCatalog(home, {
                specs: [{ id: 'x', name: 'X', flows: ['nope'] }],
                flows: [],
            }),
        ).rejects.toThrow('引用了不存在的工作流');
        await expect(
            writeFlowCatalog(home, {
                specs: [{ id: 'x', name: 'X', flows: ['normal'], types: [{ id: 't', name: 'T', flowId: 'normal' }] }],
                flows: [defaultFlowCatalog().flows[0]!],
            }),
        ).resolves.toBeUndefined();
    });

    it('审批挡设置：默认 auto；saveFlowSettings 落盘回读；非法值拒', async () => {
        expect(await readFlowSettings(home)).toEqual({ approvalMode: 'auto' });
        expect(await saveFlowSettings(home, { approvalMode: 'human' })).toEqual({ approvalMode: 'human' });
        expect(await readFlowSettings(home)).toEqual({ approvalMode: 'human' });
        await expect(saveFlowSettings(home, { approvalMode: 'nope' as never })).rejects.toThrow('auto / human');
    });

    it('readFlowSource：返回实际落盘文件原文（index / settings / flow.yaml / spec.yaml）', async () => {
        await saveFlowSettings(home, { approvalMode: 'human' });
        const files = await readFlowSource(home);
        const paths = files.map((file) => file.path);
        expect(paths).toEqual(
            expect.arrayContaining(['index.json', 'settings.json', 'flows/normal/flow.yaml', 'specs/default/spec.yaml']),
        );
        expect(paths.some((path) => path.endsWith('.json') && path !== 'index.json' && path !== 'settings.json')).toBe(false);
        expect(files.find((file) => file.path === 'settings.json')?.content).toContain('"human"');
        expect(files.find((file) => file.path === 'flows/normal/flow.yaml')?.content).toContain('desc:');
    });
});
