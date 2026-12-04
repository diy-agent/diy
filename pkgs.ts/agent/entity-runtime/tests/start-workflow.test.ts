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

describe('start_workflow', () => {
    it('正常调用：宿主拿到 trim 过的 units，缺省不带 templateId', async () => {
        const { host, calls } = makeHost();
        const tool = startWorkflowTool(host);
        const result = (await runTool(tool, {
            title: '  工作流页显示进度  ',
            summary: '  给工作流页加两个显示  ',
            templateId: 'dev-review',
            units: [
                { title: '  登录页  ', instruction: ' 实现登录页，支持手机号登录 ' },
                { title: '登录后端', instruction: '实现 /login 接口与校验' },
            ],
        })) as { ok: boolean; runId: string; link: string; units: number };

        expect(calls).toHaveLength(1);
        expect(calls[0]?.title).toBe('工作流页显示进度');
        expect(calls[0]?.summary).toBe('给工作流页加两个显示');
        expect(calls[0]?.templateId).toBe('dev-review');
        expect(calls[0]?.units).toEqual([
            { title: '登录页', instruction: '实现登录页，支持手机号登录' },
            { title: '登录后端', instruction: '实现 /login 接口与校验' },
        ]);
        expect(result.ok).toBe(true);
        expect(result.runId).toBe('wf-test1');
        expect(result.link).toBe('/workflow/wf-test1');
        expect(result.units).toBe(2);
    });

    it('模板 id 不存在：当场报错并列出可用的', async () => {
        const { host, calls } = makeHost();
        const tool = startWorkflowTool(host);
        await expect(
            runTool(tool, {
                title: '做甲',
                summary: '做甲',
                templateId: 'nope',
                units: [{ title: '甲', instruction: '做甲' }],
            }),
        ).rejects.toThrow(/可用的：dev-review \/ other/);
        expect(calls).toHaveLength(0);
    });

    it('标题或指令为空：报错，不启动', async () => {
        const { host, calls } = makeHost();
        const tool = startWorkflowTool(host);
        await expect(
            runTool(tool, {
                title: '做甲',
                summary: '做甲',
                templateId: 'dev-review',
                units: [{ title: '  ', instruction: '做甲' }],
            }),
        ).rejects.toThrow(/不能为空/);
        await expect(
            runTool(tool, {
                title: '做甲',
                summary: '  ',
                templateId: 'dev-review',
                units: [{ title: '甲', instruction: '做甲' }],
            }),
        ).rejects.toThrow(/总目标/);
        expect(calls).toHaveLength(0);
    });

    it('宿主返回的 runId 原样交给模型（正文里要给人链）', async () => {
        const { host } = makeHost({ start: async () => ({ runId: 'wf-abc', roomId: 'room-9' }) });
        const tool = startWorkflowTool(host);
        const result = (await runTool(tool, {
            title: '做甲',
            summary: '做甲',
            templateId: 'dev-review',
            units: [{ title: '甲', instruction: '做甲' }],
        })) as {
            link: string;
            note: string;
        };
        expect(result.link).toBe('/workflow/wf-abc');
        expect(result.note).toContain('/workflow/wf-abc');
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
