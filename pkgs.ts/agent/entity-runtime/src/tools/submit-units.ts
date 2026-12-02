// tools/submit-units.ts —— `submit_units`：plan 节点的唯一出口。
//
// 用户 2026-12-02 定的模型：plan 节点把目标拆成 N 个工作单元，下游节点（scope=unit）
// 对每个单元各执行一次。和 `submit_step_result` 同一个套路（函数化）：
// 拆分**不是**「让模型写一段 JSON 然后宿主解析」，而是强制工具调用，参数就是单元列表。
//
// 为什么单元要带 instruction：拆出来的每个单元都是独立工作，需要它自己的指令
// （「实现 OAuth 后端」不等于「实现登录页」）—— 这一步只有 planner 知道。

import { tool } from 'ai';
import { z } from 'zod';

export interface UnitDraft {
    readonly id: string;
    readonly title: string;
    readonly instruction: string;
}

export interface SubmitUnitsHost {
    readonly roomId: string;
    readonly onUnits: (units: UnitDraft[]) => Promise<void> | void;
}

export const UNIT_ID_RE = /^[a-z][a-z0-9_-]{0,23}$/;

export function submitUnitsTool(host: SubmitUnitsHost) {
    return tool({
        description:
            '提交这一步拆分出的工作单元列表（plan 节点的唯一出口）。' +
            '每个单元需要 id（小写英文/数字/-_，≤24）、title（一句话）、instruction（这一步要做什么）。' +
            '拆 2~4 个单元为宜；每个单元要能独立验收。**必须调用它**，否则这一步不算完成。',
        inputSchema: z.object({
            units: z
                .array(
                    z.object({
                        id: z.string().describe('单元 id：小写英文/数字/_/-，≤24，例如 w1'),
                        title: z.string().describe('一句话标题'),
                        instruction: z.string().describe('这个单元要做什么（会进入该单元的步骤提示词）'),
                    }),
                )
                .min(1)
                .max(8)
                .describe('拆出的工作单元（2~4 个为宜）'),
        }),
        execute: async (input) => {
            const seen = new Set<string>();
            const units: UnitDraft[] = input.units.map((unit) => {
                const id = unit.id.trim();
                if (!UNIT_ID_RE.test(id)) throw new Error(`单元 id 不合法：${JSON.stringify(unit.id)}`);
                if (seen.has(id)) throw new Error(`单元 id 重复：${id}`);
                seen.add(id);
                if (unit.title.trim() === '') throw new Error(`单元 ${id} 的 title 为空`);
                if (unit.instruction.trim() === '') throw new Error(`单元 ${id} 的 instruction 为空`);
                return { id, title: unit.title.trim(), instruction: unit.instruction.trim() };
            });
            await host.onUnits(units);
            return { ok: true, count: units.length };
        },
    });
}
