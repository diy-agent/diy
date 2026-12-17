// requirements-remind.test.ts —— 「提醒模型把人的话变成需求」的三档开关与措辞（2026-12-16 批次为中心）
//
// 这一层最容易坏的不是逻辑，而是**口径分叉**：A（system）、B（requirements.hint）、C（工具描述）
// 各说一套「需求 vs 步骤」，模型就会按最宽松的那句办事。所以这里钉三件事：
//   · 档位解析：`off` / 组合 / 写错字母时不至于让提醒整体消失
//   · 三档措辞都含同一条判据（需要人工核对的软约束，用「同一份常量」保证）
//   · B 的触发条件：只在「账本空 / 有人发言 / 待验收 / 有准备批没开始」时出现
import { describe, expect, it } from 'vitest';

import {
    ARTIFACT_REPORT,
    LEDGER_SHAPE,
    DIR_OWNERSHIP,
    envelopeHint,
    parseRemindMode,
    promptReminder,
    resolveRemindMode,
    toolReminder,
    type RemindMode,
} from '../src/requirements-remind';
import { batchesContextValue, requirementsSummaryValue, type RequirementsContextSource } from '@diy-agent/work';

const ALL: RemindMode = { prompt: true, envelope: true, tool: true };

describe('档位解析', () => {
    it('空 = 全开；off / none / 0 = 全关', () => {
        expect(parseRemindMode(undefined)).toEqual(ALL);
        expect(parseRemindMode('')).toEqual(ALL);
        for (const off of ['off', 'none', '0', 'OFF']) {
            expect(parseRemindMode(off)).toEqual({ prompt: false, envelope: false, tool: false });
        }
    });

    it('字母组合各自独立；写错的字母被忽略（不能让提醒整体消失）', () => {
        expect(parseRemindMode('a')).toEqual({ prompt: true, envelope: false, tool: false });
        expect(parseRemindMode('bc')).toEqual({ prompt: false, envelope: true, tool: true });
        expect(parseRemindMode('ab?c')).toEqual(ALL);
    });

    it('环境变量优先于文件；两处都没有 = 全开', () => {
        expect(resolveRemindMode({ env: { DIY2_REQUIREMENTS_REMIND: 'off' }, home: '/nonexistent' })).toEqual({
            prompt: false,
            envelope: false,
            tool: false,
        });
        expect(resolveRemindMode({ env: {}, home: '/nonexistent' })).toEqual(ALL);
    });
});

describe('三档措辞', () => {
    it('同一份判据只出现一份：C 开着时 A 不再重复（C 关着时退回 A）', () => {
        expect(toolReminder(ALL)).toContain(LEDGER_SHAPE);
        expect(promptReminder(ALL)).not.toContain(LEDGER_SHAPE);
        expect(promptReminder(ALL)).not.toContain('落条目先定形状');
        expect(promptReminder({ prompt: true, envelope: false, tool: false })).toContain(LEDGER_SHAPE);
        expect(promptReminder(ALL)).toContain('requirement_upsert');
        expect(promptReminder(ALL)).toContain('vars.batches');
        expect(promptReminder(ALL)).not.toContain('requirement_add');
        expect(LEDGER_SHAPE).not.toContain('requirement_focus');
        expect(LEDGER_SHAPE).not.toContain('requirement_update');
        // 2026-12-17 用户：人界面没有勾选能力，勾选只有 AI 能做（不能只说「你只负责标 done」）
        expect(LEDGER_SHAPE).toContain('人界面没有打勾');
        expect(LEDGER_SHAPE).toContain('人只写意见');
        expect(LEDGER_SHAPE).toContain('没标 done = 人无法验收');
    });

    it('常驻提示词要求产物带「地址 / 用途 / 寿命」，且点名禁止 worktree 绝对路径', () => {
        const prompt = promptReminder(ALL);
        expect(prompt).toContain(ARTIFACT_REPORT);
        expect(prompt).toContain('地址');
        expect(prompt).toContain('寿命');
        // 这条是今天踩过的：阶段文档只在 worktree 里，删掉分支人再点就是 404
        expect(prompt).toContain('file://');
    });

    it('常驻提示词给目录归属口径：目录名不是证据、已合入≠没人用、禁断言「另一个 bot」', () => {
        const prompt = promptReminder(ALL);
        expect(prompt).toContain(DIR_OWNERSHIP);
        // 实证过的三处：猜「别人」→ 写进 journal → 后面每轮当事实引用
        expect(prompt).toContain('不是归属证据');
        expect(prompt).toContain('不要断言「另一个 bot 正在写」');
        expect(prompt).toContain('每个房间一条独立会话');
        expect(prompt).toContain('不等于');
        expect(prompt).toContain('不删');
    });

    it('关掉的档位产出空串（不是缺省文案 —— 否则「关」等于没关）', () => {
        const off: RemindMode = { prompt: false, envelope: false, tool: false };
        expect(promptReminder(off)).toBe('');
        expect(toolReminder(off)).toBe('');
        expect(envelopeHint(off, { empty: true, humanSince: true, noActive: false, batchWaiting: false, activeId: null, activeOpen: 0 })).toBeUndefined();
    });
});

describe('B 档的触发条件', () => {
    it('账本空 ⇒ 给一条「先落一条需求」', () => {
        expect(envelopeHint(ALL, { empty: true, humanSince: false, noActive: false, batchWaiting: false, activeId: null, activeOpen: 0 })).toContain(
            '账本还是空的',
        );
    });

    it('上次账本变更之后有人发言 ⇒ 提醒判新需求', () => {
        expect(
            envelopeHint(ALL, { empty: false, humanSince: true, noActive: false, batchWaiting: false, activeId: null, activeOpen: 0 }),
        ).toContain('有人发言');
    });

    it('当前批需求全标 done ⇒ 提醒去喊一句「等你验收」（验收是人点一下）', () => {
        const hint = envelopeHint(ALL, { empty: false, humanSince: false, noActive: false, batchWaiting: true, activeId: null, activeOpen: 0 });
        expect(hint).toContain('等你验收');
        expect(hint).toContain('验收是人点一下');
    });

    it('active 批还有 open 需求 ⇒ 每轮提醒「勾选只有你能做人界面没有打勾按钮」并立刻标 done', () => {
        const hint = envelopeHint(ALL, {
            empty: false,
            humanSince: true,
            noActive: false,
            batchWaiting: false,
            activeId: '2',
            activeOpen: 3,
        });
        expect(hint).toContain('批 2');
        expect(hint).toContain('3 条需求是 open');
        expect(hint).toContain('人的界面没有打勾按钮');
        expect(hint).toContain('requirement_upsert');
        expect(hint).toContain('status: "done"');
        // 不能又跑回「有人发言就先拆新需求」而漏掉当前批标 done
        expect(hint).not.toContain('有人发言');
    });

    it('有准备批但没有进行中的批 ⇒ 提醒先 start 再动手', () => {
        const hint = envelopeHint(ALL, { empty: false, humanSince: false, noActive: true, batchWaiting: false, activeId: null, activeOpen: 0 });
        expect(hint).toContain('batch');
        expect(hint).toContain('active');
    });

    it('空账本优先说「先拆」—— 不叠加别的提醒', () => {
        const hint = envelopeHint(ALL, { empty: true, humanSince: true, noActive: false, batchWaiting: false, activeId: null, activeOpen: 0 });
        expect(hint).toContain('账本还是空的');
        expect(hint).not.toContain('requirement_focus');
    });

    it('账本非空、也没有新发言 ⇒ 不出 hint（不常驻噪音）', () => {
        expect(
            envelopeHint(ALL, { empty: false, humanSince: false, noActive: false, batchWaiting: false, activeId: null, activeOpen: 0 }),
        ).toBeUndefined();
    });
});

describe('上下文两节对 hint 的处理', () => {
    const empty: RequirementsContextSource = { requirements: [], batches: [] };

    it('空树 + 有 hint ⇒ requirements 节仍在（内容就是那条 hint）', () => {
        expect(requirementsSummaryValue(empty, '先把这句话拆成需求')).toEqual({ hint: '先把这句话拆成需求' });
    });

    it('空树 + 没 hint ⇒ requirements 节缺席（不造空壳）', () => {
        expect(requirementsSummaryValue(empty)).toBeUndefined();
        expect(batchesContextValue(empty)).toBeUndefined();
    });

    it('非空树 + hint ⇒ counts 与 hint 同时给', () => {
        const src: RequirementsContextSource = {
            requirements: [{ id: 'u1', requirement: '需求一', status: 'open', seq: 1 }],
            batches: [],
        };
        const value = requirementsSummaryValue(src, '有新发言');
        expect(value?.hint).toBe('有新发言');
        expect(value?.counts).toEqual({ open: 1, done: 0, closed: 0 });
    });

    it('batches 节：只列未完成批（prep / active），已收的批不进上下文', () => {
        const src: RequirementsContextSource = {
            requirements: [{ id: 'u1', requirement: '需求一', status: 'done', seq: 1 }],
            batches: [
                {
                    id: '1',
                    title: '进行中',
                    status: 'active',
                    requirements: ['u1'],
                    plan: '',
                    todos: [],
                    accept: '',
                    invariant: '',
                    git: { worktree: '', branch: '', pr: '' },
                    memo: '记一笔',
                    notes: [],
                },
                {
                    id: '2',
                    title: '已收',
                    status: 'closed',
                    requirements: [],
                    plan: '',
                    todos: [],
                    accept: '',
                    invariant: '',
                    git: { worktree: '', branch: '', pr: '' },
                    notes: [],
                },
            ],
        };
        const value = batchesContextValue(src);
        expect(Object.keys(value ?? {})).toEqual(['1']);
        expect(value?.['1']?.requirements).toEqual([{ id: 'u1', number: 0, requirement: '需求一', status: 'done' }]);
        expect(value?.['1']?.memo).toBe('记一笔');
    });
});
