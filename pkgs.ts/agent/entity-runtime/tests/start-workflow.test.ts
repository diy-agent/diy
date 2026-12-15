// start-workflow.test.ts —— `start_workflow`：bot 把讨论清楚的一件事定成需求边界、交给工作流跑。
//
// 用户 2026-12-04 定的场景 A：人跟 bot 讨论清楚需求 → bot 给出需求边界（目的 + 需求清单带验收）
// → **bot 启动工作流**。这里钉住四件：
//   · 宿主收到的是 trim 过的 title / objective，需求 id 由工具生成（r1..rN）；
//   · 模板 id 瞎写时**当场报错并列出可用的**（不让它交给 500 行外的 start 去炸）；
//   · **不收 items**（2026-12-06：多工作项模型的表早删了，留着参数只会让模型白想一遍分解）；
//   · 工具只在「宿主给了这个能力」的房间装配（任务房；工作流房/项目房没有）。

import { describe, expect, it } from 'vitest';

import { buildRoomTools } from '../../room-tools/src/index';
import { startWorkflowTool, type StartWorkflowHost } from '../../room-tools/src/start-workflow';

function makeHost(overrides: Partial<StartWorkflowHost> = {}): {
    host: StartWorkflowHost;
    calls: Parameters<StartWorkflowHost['start']>[0][];
} {
    const calls: Parameters<StartWorkflowHost['start']>[0][] = [];
    const host: StartWorkflowHost = {
        start: async (input) => {
            calls.push(input);
            return { runId: 'wf-test1', chatId: 'room-1' };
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

describe('start_workflow（需求边界）', () => {
    const BASE = {
        title: '工作流页显示进度',
        templateId: 'dev-review',
        objective: '工作流页一眼看出进度',
        requirements: [
            { title: '显示总数', accept: '页面上能看到 total' },
            { title: '显示已完成数', accept: '数字随运行状态变化' },
        ],
    };

    it('正常调用：需求自动生成 r1..rN，宿主收到完整边界', async () => {
        const { host, calls } = makeHost();
        const tool = startWorkflowTool(host);
        const result = (await runTool(tool, {
            ...BASE,
            title: '  工作流页显示进度  ',
            objective: '  工作流页一眼看出进度  ',
        })) as { ok: boolean; runId: string; link: string; needs: number };

        expect(calls).toHaveLength(1);
        expect(calls[0]?.title).toBe('工作流页显示进度');
        expect(calls[0]?.objective).toBe('工作流页一眼看出进度');
        expect(calls[0]?.requirements.map((need) => need.id)).toEqual(['r1', 'r2']);
        expect(calls[0]?.requirements[0]).toMatchObject({ title: '显示总数', accept: '页面上能看到 total' });
        expect(calls[0]?.templateId).toBe('dev-review');
        expect(result.link).toBe('/workflow/wf-test1');
        expect(result.needs).toBe(2);
    });

    /*
     * 2026-12-06：`items`（工作项分解 + covers）从工具上删掉了。
     *
     * 它原先只为旧的多工作项模型服务，而那张表在迁移 051 就删了 —— 宿主收到 items 直接丢
     * （见 apps/diy2/server/app.ts）。留着它的代价是：description 教模型填 covers，
     * execute 还有两段真校验，模型为了过校验多写一遍分解，人却永远看不到。
     * 这里钉住「入口没有 items」这件事，防止它被谁顺手加回来。
     */
    it('不再收 items：schema 里没有这个字段，描述里也不再提 covers', () => {
        const { host } = makeHost();
        const tool = startWorkflowTool(host) as unknown as {
            description: string;
            inputSchema: { shape?: Record<string, unknown> };
        };
        expect(Object.keys(tool.inputSchema.shape ?? {})).toEqual(['title', 'templateId', 'objective', 'requirements']);
        expect(tool.description).not.toContain('covers');
        expect(tool.description).not.toMatch(/items/);
    });

    it('调用方多给 items 也不会送到宿主（边界只传需求）', async () => {
        const { host, calls } = makeHost();
        const tool = startWorkflowTool(host);
        await runTool(tool, {
            ...BASE,
            items: [{ title: '旧客户端还在传', instruction: '会被忽略', covers: ['r1'] }],
        });
        expect(calls).toHaveLength(1);
        expect(Object.keys(calls[0] ?? {})).toEqual(['title', 'templateId', 'objective', 'requirements']);
    });

    it('模板 id 不存在：当场报错并列出可用的', async () => {
        const { host, calls } = makeHost();
        const tool = startWorkflowTool(host);
        await expect(runTool(tool, { ...BASE, templateId: 'nope' })).rejects.toThrow(/可用的：dev-review \/ other/);
        expect(calls).toHaveLength(0);
    });

    it('需求缺 title 或 accept：报错，不启动', async () => {
        const { host, calls } = makeHost();
        const tool = startWorkflowTool(host);
        await expect(
            runTool(tool, { ...BASE, requirements: [{ title: '只有标题', accept: '   ' }] }),
        ).rejects.toThrow(/title 与 accept 都不能为空/);
        expect(calls).toHaveLength(0);
    });
});

describe('装配条件（任务房才有）', () => {
    const host: StartWorkflowHost = {
        start: async () => ({ runId: 'wf-x', chatId: 'r' }),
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
