// workItems-remind.test.ts —— 「提醒模型把人的话变成WorkItem」的三档开关与措辞（2026-12-16 批次为中心）
//
// 这一层最容易坏的不是逻辑，而是**口径分叉**：A（system）、B（workItems.hint）、C（工具描述）
// 各说一套「WorkItem vs 步骤」，模型就会按最宽松的那句办事。所以这里钉三件事：
//   · 档位解析：`off` / 组合 / 写错字母时不至于让提醒整体消失
//   · 三档措辞都含同一条判据（需要人工核对的软约束，用「同一份常量」保证）
//   · B 的触发条件：只在「账本空 / 有人发言 / 待验收 / 有准备批没开始」时出现
import { describe, expect, it } from 'vitest';

import {
    ARTIFACT_REPORT,
    LEDGER_SHAPE,
    DIR_OWNERSHIP,
    envelopeHint,
    flowPendingOf,
    parseRemindMode,
    promptReminder,
    resolveRemindMode,
    toolReminder,
    type RemindMode,
} from '../src/workItems-remind';
import { defaultFlowCatalog } from '@diy-agent/protocol';
import { batchesContextValue, workItemsSummaryValue, type WorkItemsContextSource } from '@diy-agent/work';

const ALL: RemindMode = { prompt: true, envelope: true, tool: true };

describe('档位解析', () => {
    it('空 = 全开；off / none / 0 = 全关', async () => {
        expect(parseRemindMode(undefined)).toEqual(ALL);
        expect(parseRemindMode('')).toEqual(ALL);
        for (const off of ['off', 'none', '0', 'OFF']) {
            expect(parseRemindMode(off)).toEqual({ prompt: false, envelope: false, tool: false });
        }
    });

    it('字母组合各自独立；写错的字母被忽略（不能让提醒整体消失）', async () => {
        expect(parseRemindMode('a')).toEqual({ prompt: true, envelope: false, tool: false });
        expect(parseRemindMode('bc')).toEqual({ prompt: false, envelope: true, tool: true });
        expect(parseRemindMode('ab?c')).toEqual(ALL);
    });

    it('环境变量优先于文件；两处都没有 = 全开', async () => {
        expect(resolveRemindMode({ env: { DIY2_WORKITEMS_REMIND: 'off' }, home: '/nonexistent' })).toEqual({
            prompt: false,
            envelope: false,
            tool: false,
        });
        expect(resolveRemindMode({ env: {}, home: '/nonexistent' })).toEqual(ALL);
    });
});

describe('三档措辞', () => {
    it('同一份判据只出现一份：C 开着时 A 不再重复（C 关着时退回 A）', async () => {
        expect(toolReminder(ALL)).toContain(LEDGER_SHAPE);
        expect(promptReminder(ALL)).not.toContain(LEDGER_SHAPE);
        expect(promptReminder(ALL)).not.toContain('落条目先定形状');
        expect(promptReminder({ prompt: true, envelope: false, tool: false })).toContain(LEDGER_SHAPE);
        expect(promptReminder(ALL)).toContain('workitem_upsert');
        expect(promptReminder(ALL)).toContain('vars.batches');
        expect(promptReminder(ALL)).not.toContain('workitem_add');
        expect(LEDGER_SHAPE).not.toContain('workitem_focus');
        expect(LEDGER_SHAPE).not.toContain('workitem_update');
        // 2026-12-17 用户：人界面没有勾选能力，勾选只有 AI 能做（不能只说「你只负责标 done」）
        expect(LEDGER_SHAPE).toContain('人界面没有打勾');
        expect(LEDGER_SHAPE).toContain('人只写修改要求');
        expect(LEDGER_SHAPE).toContain('没标 done = 你的活没交付');
        expect(LEDGER_SHAPE).toContain('审批挡');
        // 2026-12-23 用户裁：done 的判据 = 开发活动完成（worktree 里功能做完、开 PR 交 review）；
        // review / 合入 / 上线 / 验收属流程层，不改变WorkItem状态（流程态仍在设计中）
        expect(LEDGER_SHAPE).toContain('开发活动完成');
        expect(LEDGER_SHAPE).toContain('流程层');
    });

    it('常驻提示词要求产物带「地址 / 用途 / 寿命」，且点名禁止 worktree 绝对路径', async () => {
        const prompt = promptReminder(ALL);
        expect(prompt).toContain(ARTIFACT_REPORT);
        expect(prompt).toContain('地址');
        expect(prompt).toContain('寿命');
        // 这条是今天踩过的：阶段文档只在 worktree 里，删掉分支人再点就是 404
        expect(prompt).toContain('file://');
    });

    it('常驻提示词给目录归属口径：目录名不是证据、已合入≠没人用、禁断言「另一个 bot」', async () => {
        const prompt = promptReminder(ALL);
        expect(prompt).toContain(DIR_OWNERSHIP);
        // 实证过的三处：猜「别人」→ 写进 journal → 后面每轮当事实引用
        expect(prompt).toContain('不是归属证据');
        expect(prompt).toContain('不要断言「另一个 bot 正在写」');
        expect(prompt).toContain('每个房间一条独立会话');
        expect(prompt).toContain('不等于');
        expect(prompt).toContain('不删');
    });

    it('关掉的档位产出空串（不是缺省文案 —— 否则「关」等于没关）', async () => {
        const off: RemindMode = { prompt: false, envelope: false, tool: false };
        expect(promptReminder(off)).toBe('');
        expect(toolReminder(off)).toBe('');
        expect(envelopeHint(off, { empty: true, humanSince: true, waiting: [], inProgress: [], openCount: 0 })).toBeUndefined();
    });
});

describe('B 档的触发条件', () => {
    it('账本空 ⇒ 给一条「先落一条WorkItem」', async () => {
        expect(envelopeHint(ALL, { empty: true, humanSince: false, waiting: [], inProgress: [], openCount: 0 })).toContain(
            '账本还是空的',
        );
    });

    it('上次账本变更之后有人发言 ⇒ 提醒判新WorkItem', async () => {
        expect(
            envelopeHint(ALL, { empty: false, humanSince: true, waiting: [], inProgress: [], openCount: 0 }),
        ).toContain('有人发言');
    });

    it('有批WorkItem全标 done ⇒ 自动挡（默认）提醒直接 accept；人参与挡才说「等你验收」', async () => {
        const auto = envelopeHint(ALL, { empty: false, humanSince: false, waiting: ['2'], inProgress: [], openCount: 0 });
        expect(auto).toContain('批 2');
        expect(auto).toContain('自动挡');
        expect(auto).toContain('batch({ action: "accept"');
        expect(auto).not.toContain('等你验收');
        const human = envelopeHint(ALL, {
            empty: false,
            humanSince: false,
            waiting: ['2'],
            inProgress: [],
            openCount: 0,
            approvalMode: 'human',
        });
        expect(human).toContain('等你验收');
        expect(human).toContain('人参与挡');
    });

    it('flow 还没走完（批 22 / u74）⇒ 提醒当前步去推 flow，不说「等你验收」', async () => {
        const hint = envelopeHint(ALL, {
            empty: false,
            humanSince: false,
            waiting: [],
            inProgress: ['2'],
            openCount: 0,
            flowPending: [{ id: '2', step: '开发' }],
        });
        expect(hint).toContain('批 2（flow 还没走完，当前阶段：开发）');
        expect(hint).toContain('batch({ action: "advance"');
        expect(hint).toContain('batch({ action: "accept"');
        expect(hint).not.toContain('等你验收');
    });

    it('flowPendingOf：只算进行中的批（未开始 / 待验收 / 无 flow 不催），点出当前阶段标题', async () => {
        const catalog = defaultFlowCatalog();
        const list = flowPendingOf(
            [
                // 未开始（还没落WorkItem的空批）：就算 flow 没走完也不催
                { id: '1', status: 'not_started', flow: { current: 'dev' } },
                // 进行中 + flow 没走完：进（当前阶段 = 自审）
                { id: '2', status: 'in_progress', flow: { current: 'verify' } },
                // 待验收 / 无 flow：不进
                { id: '3', status: 'awaiting_accept', flow: null },
                // flow 走完：不进
                { id: '4', status: 'in_progress', flow: { current: null } },
            ],
            catalog,
            'dev',
        );
        expect(list).toEqual([{ id: '2', step: '自审' }]);
    });

    it('多条批可同时待验收 / 同时进行中 ⇒ 批号都点出来（没有唯一 active）', async () => {
        const hint = envelopeHint(ALL, { empty: false, humanSince: false, waiting: ['3', '5'], inProgress: [], openCount: 0 });
        expect(hint).toContain('批 3、5');
    });

    it('进行中的批还有 open WorkItem ⇒ 每轮提醒「勾选只有你能做人界面没有打勾按钮」并立刻标 done', async () => {
        const hint = envelopeHint(ALL, {
            empty: false,
            humanSince: true,
            waiting: [],
            inProgress: ['2'],
            openCount: 3,
        });
        expect(hint).toContain('2');
        expect(hint).toContain('3 条WorkItem是 open');
        expect(hint).toContain('人的界面没有打勾按钮');
        expect(hint).toContain('workitem_upsert');
        expect(hint).toContain('status: "done"');
        // 不能又跑回「有人发言就先拆新WorkItem」而漏掉进行中批标 done
        expect(hint).not.toContain('有人发言');
    });

    it('空账本优先说「先拆」—— 不叠加别的提醒', async () => {
        const hint = envelopeHint(ALL, { empty: true, humanSince: true, waiting: [], inProgress: [], openCount: 0 });
        expect(hint).toContain('账本还是空的');
        expect(hint).not.toContain('workitem_focus');
    });

    it('账本非空、也没有新发言 ⇒ 不出 hint（不常驻噪音）', async () => {
        expect(
            envelopeHint(ALL, { empty: false, humanSince: false, waiting: [], inProgress: [], openCount: 0 }),
        ).toBeUndefined();
    });
});

describe('上下文两节对 hint 的处理', () => {
    const empty: WorkItemsContextSource = { workItems: [], batches: [] };

    it('空树 + 有 hint ⇒ workItems 节仍在（内容就是那条 hint）', async () => {
        expect(workItemsSummaryValue(empty, '先把这句话拆成WorkItem')).toEqual({ hint: '先把这句话拆成WorkItem' });
    });

    it('空树 + 没 hint ⇒ workItems 节缺席（不造空壳）', async () => {
        expect(workItemsSummaryValue(empty)).toBeUndefined();
        expect(batchesContextValue(empty)).toBeUndefined();
    });

    it('非空树 + hint ⇒ counts 与 hint 同时给', async () => {
        const src: WorkItemsContextSource = {
            workItems: [{ id: 'u1', workitem: 'WorkItem一', status: 'open', seq: 1 }],
            batches: [],
        };
        const value = workItemsSummaryValue(src, '有新发言');
        expect(value?.hint).toBe('有新发言');
        expect(value?.counts).toEqual({ open: 1, done: 0, closed: 0 });
    });

    it('batches 节：只列未关闭批（状态派生），已收的批不进上下文', async () => {
        const src: WorkItemsContextSource = {
            workItems: [{ id: 'u1', workitem: 'WorkItem一', status: 'done', seq: 1 }],
            batches: [
                {
                    id: '1',
                    title: '进行中',
                    status: 'in_progress',
                    workItems: ['u1'],
                    plan: '',
                    todos: [],
                    git: [],
                    notes: [],
                },
                {
                    id: '2',
                    title: '已收',
                    status: 'closed',
                    workItems: [],
                    plan: '',
                    todos: [],
                    git: [],
                    notes: [],
                },
            ],
        };
        const value = batchesContextValue(src);
        expect(Object.keys(value ?? {})).toEqual(['1']);
        expect(value?.['1']?.workItems).toEqual([{ id: 'u1', number: 0, workitem: 'WorkItem一', status: 'done' }]);
        expect('memo' in (value?.['1'] ?? {})).toBe(false);
    });
});
