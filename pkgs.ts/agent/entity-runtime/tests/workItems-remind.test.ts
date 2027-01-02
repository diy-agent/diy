// workItems-remind.test.ts —— 提醒模型的三种做法 + WorkItem 级判据（2026-12-28 批退役后）。
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { bundledSkillsDir } from '@diy-agent/skills';
import { defaultFlowCatalog } from '@diy-agent/protocol';
import {
    envelopeHint,
    flowStepOf,
    LEDGER_SHAPE,
    parseRemindMode,
    promptReminder,
    resolveRemindMode,
    toolReminder,
    WORKITEMS_SKILL_REF,
    type RemindState,
} from '../src/workItems-remind';

// Work #325 u1：A 档长规则搬到内置技能 `diy-agent-workitems/SKILL.md`（system 只留极短引用）
const WORKITEMS_SKILL = readFileSync(join(bundledSkillsDir(), 'diy-agent-workitems', 'SKILL.md'), 'utf-8');

const ALL = { prompt: true, envelope: true, tool: true };
const OFF = { prompt: false, envelope: false, tool: false };

const state = (over: Partial<RemindState> = {}): RemindState => ({
    empty: false,
    humanSince: false,
    waiting: [],
    openCount: 0,
    approvalMode: 'auto',
    ...over,
});

describe('档位解析', () => {
    it('空 = 全开；off / none / 0 = 全关', () => {
        expect(parseRemindMode('')).toEqual(ALL);
        expect(parseRemindMode('off')).toEqual(OFF);
        expect(parseRemindMode('none')).toEqual(OFF);
        expect(parseRemindMode('0')).toEqual(OFF);
    });

    it('字母组合各自独立；写错的字母被忽略', () => {
        expect(parseRemindMode('a')).toEqual({ prompt: true, envelope: false, tool: false });
        expect(parseRemindMode('bc')).toEqual({ prompt: false, envelope: true, tool: true });
        expect(parseRemindMode('abx')).toEqual({ prompt: true, envelope: true, tool: false });
    });

    it('环境变量优先于文件；两处都没有 = 全开', () => {
        expect(resolveRemindMode({ env: { DIY_WORKITEMS_REMIND: 'off' } })).toEqual(OFF);
        expect(resolveRemindMode({ env: {} })).toEqual(ALL);
    });
});

describe('三档措辞', () => {
    it('A 档只剩极短引用（指向内置技能）；LEDGER_SHAPE 只在 C 档工具描述里', () => {
        const withC = promptReminder(ALL);
        expect(withC).toContain(WORKITEMS_SKILL_REF);
        expect(withC).not.toContain(LEDGER_SHAPE);
        const withoutC = promptReminder({ prompt: true, envelope: false, tool: false });
        expect(withoutC).toBe(withC);
        expect(toolReminder(ALL)).toContain(LEDGER_SHAPE);
    });

    it('产物汇报要求（地址 / 用途 / 寿命、禁 worktree 绝对路径）在内置技能全文里', () => {
        expect(WORKITEMS_SKILL).toContain('地址');
        expect(WORKITEMS_SKILL).toContain('寿命');
        expect(WORKITEMS_SKILL).toContain('别贴 worktree 绝对路径');
    });

    it('目录归属口径在内置技能全文里', () => {
        expect(WORKITEMS_SKILL).toContain('目录名');
        expect(WORKITEMS_SKILL).toContain('不是归属证据');
    });

    it('关掉的档位产出空串', () => {
        expect(promptReminder(OFF)).toBe('');
        expect(toolReminder(OFF)).toBe('');
    });

    it('账本口径：WorkItem 直接挂 Work，没有批 / batch 工具', () => {
        for (const text of [LEDGER_SHAPE, WORKITEMS_SKILL, toolReminder(ALL)]) {
            expect(text).toContain('WorkItem');
            expect(text).not.toContain('batch({ action');
            expect(text).not.toContain('batch action');
        }
    });

    it('不再点名已删的旧工具名（worker_lease_* / delegation_*）—— 现为 work_worker_*', () => {
        for (const text of [LEDGER_SHAPE, WORKITEMS_SKILL, toolReminder(ALL)]) {
            expect(text).not.toMatch(/worker_lease_/);
            expect(text).not.toMatch(/delegation_/);
        }
        expect(LEDGER_SHAPE).toContain('work_worker_*');
    });
});

describe('B 档的触发条件', () => {
    it('账本空 ⇒ 给一条「先落一条WorkItem」', () => {
        expect(envelopeHint(ALL, state({ empty: true, humanSince: true }))).toContain('账本还是空的');
    });

    it('上次账本变更之后有人发言 ⇒ 提醒判新WorkItem', () => {
        expect(envelopeHint(ALL, state({ humanSince: true }))).toContain('有人发言');
    });

    it('有 done 待验收：auto 挡说调 works.accept 结案（不自动关），human 挡说等人点', () => {
        const autoHint = envelopeHint(ALL, state({ waiting: ['#1'], approvalMode: 'auto' }));
        expect(autoHint).toContain('#1 已标 done 等验收');
        expect(autoHint).toContain('自动挡');
        expect(autoHint).toContain('works.accept');
        expect(autoHint).toContain('不调不会自动关');
        const humanHint = envelopeHint(ALL, state({ waiting: ['#1'], approvalMode: 'human' }));
        expect(humanHint).toContain('人接管挡');
        expect(humanHint).toContain('等人点验收');
    });

    it('flow 还没走完 ⇒ 提醒当前步去推 flow', () => {
        const hint = envelopeHint(ALL, state({ flowStep: 'verify', openCount: 0 }));
        expect(hint).toContain('flow 还没走完');
        expect(hint).toContain('verify');
        expect(hint).toContain('api.flows.advance');
    });

    it('有 open WorkItem ⇒ 提醒「勾选只有你能做」并立刻标 done', () => {
        const hint = envelopeHint(ALL, state({ openCount: 2 }));
        expect(hint).toContain('还有 2 条 WorkItem 是 open');
        expect(hint).toContain('勾选只有你能做');
        expect(hint).toContain('workitem_upsert');
    });

    it('账本非空、也没有新发言 / 无待办 ⇒ 不出 hint（不常驻噪音）', () => {
        expect(envelopeHint(ALL, state())).toBeUndefined();
    });

    it('账本空优先说「先拆」—— 不叠加别的提醒', () => {
        const hint = envelopeHint(ALL, state({ empty: true, waiting: ['#1'] }));
        expect(hint).toContain('账本还是空的');
        expect(hint).not.toContain('#1');
    });

    it('flowStepOf：无 flow / 走完 / 待评估 / 当前阶段', () => {
        const catalog = defaultFlowCatalog();
        expect(flowStepOf(catalog, null, 'accept')).toBeUndefined();
        expect(flowStepOf(catalog, 'normal', null)).toBeUndefined();
        expect(flowStepOf(catalog, 'normal', '__assess__')).toContain('待评估');
        expect(flowStepOf(catalog, 'normal', 'work')).toBe('做事');
    });
});
