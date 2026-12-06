// start-workflow.test.ts —— `start_workflow`：bot 把讨论清楚的一件事拆成工作单元、交给工作流跑。
//
// 用户 2026-12-04 定的场景 A：人跟 bot 讨论清楚需求 → bot 分析怎么做 → **bot 启动工作流**
// （输入多个工作单元）。这里钉住三件：
//   · 参数只要 title + instruction，宿主收到的是 trim 过的（id 由宿主生成）；
//   · 模板 id 瞎写时**当场报错并列出可用的**（不让它交给 500 行外的 start 去炸）；
//   · 工具只在「宿主给了这个能力」的房间装配（任务房；工作流房/项目房没有）。

import { describe, expect, it } from 'vitest';

import { buildRoomTools } from '../src/tools/index';
import { startWorkflowTool, type StartWorkflowHost } from '../src/tools/start-workflow';

function makeHost(overrides: Partial<StartWorkflowHost> = {}): {
    host: StartWorkflowHost;
    calls: Parameters<StartWorkflowHost['start']>[0][];
} {
    const calls: Parameters<StartWorkflowHost['start']>[0][] = [];
    const host: StartWorkflowHost = {
        start: async (input) => {
            calls.push(input);
            return { runId: 'wf-test1', roomId: 'room-1' };
        },
        templates: () => [
            { id: 'dev-review', name: '两步开发' },
            { id: 'other', name: '别的模板' },
        ],
        ...overrides,
    };
    return { host, calls };
}

/** 直接拿工具定义里的 execute 调（绕开模型的参数解码，测的是我们的那层校验） */
async function runTool(tool: ReturnType<typeof startWorkflowTool>, input: unknown): Promise<unknown> {
    const execute = (tool as unknown as { execute: (input: unknown) => Promise<unknown> }).execute;
    return execute(input);
}

describe('start_workflow（需求批次）', () => {
    const BASE = {
        title: '工作流页显示进度',
        templateId: 'dev-review',
        objective: '工作流页一眼看出进度',
        requirements: [
            { title: '显示工作项总数', accept: '页面上能看到 total' },
            { title: '显示已完成数', accept: '数字随运行状态变化' },
        ],
        items: [
            { title: '加总数显示', instruction: '在工作流页顶部显示总数', covers: ['r1'] },
            { title: '加完成数显示', instruction: '在工作流页顶部显示完成数', covers: ['r2'] },
        ],
    };

    it('正常调用：需求自动 generation r1..rN，工作项带 covers，宿主收到完整边界', async () => {
        const { host, calls } = makeHost();
        const tool = startWorkflowTool(host);
        const result = (await runTool(tool, {
            ...BASE,
            title: '  工作流页显示进度  ',
            objective: '  工作流页一眼看出进度  ',
        })) as { ok: boolean; runId: string; link: string; units: number };

        expect(calls).toHaveLength(1);
        expect(calls[0]?.title).toBe('工作流页显示进度');
        expect(calls[0]?.objective).toBe('工作流页一眼看出进度');
        expect(calls[0]?.requirements.map((need) => need.id)).toEqual(['r1', 'r2']);
        expect(calls[0]?.requirements[0]).toMatchObject({ title: '显示工作项总数', accept: '页面上能看到 total' });
        expect(calls[0]?.items[0]?.covers).toEqual(['r1']);
        expect(calls[0]?.templateId).toBe('dev-review');
        expect(result.link).toBe('/workflow/wf-test1');
        expect(result.units).toBe(2);
    });

    it('covers 引用不存在的需求：报错，不启动', async () => {
        const { host, calls } = makeHost();
        const tool = startWorkflowTool(host);
        await expect(
            runTool(tool, {
                ...BASE,
                items: [{ title: '甲', instruction: '做甲', covers: ['r9'] }],
            }),
        ).rejects.toThrow(/不存在的需求：r9/);
        expect(calls).toHaveLength(0);
    });

    it('有条需求没人覆盖：拒绝启动（不做的需求不该写进边界）', async () => {
        const { host, calls } = makeHost();
        const tool = startWorkflowTool(host);
        await expect(
            runTool(tool, {
                ...BASE,
                items: [{ title: '甲', instruction: '做甲', covers: ['r1'] }],
            }),
        ).rejects.toThrow(/没有任何工作项覆盖/);
        expect(calls).toHaveLength(0);
    });

    it('模板 id 不存在：当场报错并列出可用的', async () => {
        const { host, calls } = makeHost();
        const tool = startWorkflowTool(host);
        await expect(runTool(tool, { ...BASE, templateId: 'nope' })).rejects.toThrow(/可用的：dev-review \/ other/);
        expect(calls).toHaveLength(0);
    });

    it('一个工作项可以 covers 多条需求（合并），也允许', async () => {
        const { host, calls } = makeHost();
        const tool = startWorkflowTool(host);
        await runTool(tool, {
            ...BASE,
            items: [{ title: '两项一起改', instruction: '同处一个组件，一起改', covers: ['r1', 'r2'] }],
        });
        expect(calls[0]?.items[0]?.covers).toEqual(['r1', 'r2']);
    });
});

describe('装配条件（任务房才有）', () => {
    const host: StartWorkflowHost = {
        start: async () => ({ runId: 'wf-x', roomId: 'r' }),
        templates: () => [{ id: 'dev-review', name: '两步开发' }],
    };

    it('给了能力就有这个工具', () => {
        const tools = buildRoomTools({ cwd: '/tmp', startWorkflow: host });
        expect(Object.keys(tools)).toContain('start_workflow');
    });

    it('不给就没有（工作流房 / 项目房走的就是这条）', () => {
        const tools = buildRoomTools({ cwd: '/tmp' });
        expect(Object.keys(tools)).not.toContain('start_workflow');
    });
});
