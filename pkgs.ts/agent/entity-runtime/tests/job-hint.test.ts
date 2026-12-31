// job-hint.test.ts —— 锁住 job 使用判据的提示词（知识库 `app/rule#job-when` 的落地）。
//
// 为什么要有：原文「后台长活（构建 / **测试** / 装依赖）用 background」把测试列进了
// 该 job 的例子，于是 check / test / tsc 全被后台化 —— job runs 从每日 26 涨到 138
// （2026-11-26 查）。**例子会过时，判据不会**，所以这里锁判据、并禁止旧例子回来。

//
// 2026-12-31（Work #325 u1）：判据全文搬到内置技能 `diy-agent-jobs/SKILL.md`（不再常驻 system）；
// 这里改读技能文件锁住同一份判据（system 里只剩 JOB_HINT_BODY 的极短引用）。
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { bundledSkillsDir } from '@diy-agent/skills';
import { JOB_HINT_BODY } from '../src/bot-runtime';

const JOB_SKILL = readFileSync(join(bundledSkillsDir(), 'diy-agent-jobs', 'SKILL.md'), 'utf-8');

describe('JOB_HINT_BODY（job 使用判据）', () => {
    it('system 里只剩极短引用（指向内置技能 diy-agent-jobs）', async () => {
        expect(JOB_HINT_BODY).toContain('diy-agent-jobs');
        expect(JOB_HINT_BODY).not.toContain('本轮下一步要不要用它的输出');
    });

    it('给的是判据本身，不是例子', async () => {
        expect(JOB_SKILL).toContain('本轮下一步要不要用它的输出');
    });

    it('不再把「测试 / 构建 / 装依赖」列进该 job 的例子（改回旧文案就红）', async () => {
        // 旧句：「后台长活（构建 / 测试 / 装依赖）用 bash 的 background…」
        expect(JOB_SKILL).not.toContain('后台长活');
        expect(JOB_SKILL).not.toContain('装依赖');
    });

    it('明确 check / test 是前台的「轮次内工具步骤」，不是后台任务', async () => {
        expect(JOB_SKILL).toContain('轮次内的工具步骤');
        expect(JOB_SKILL).toContain('前台同步等');
        expect(JOB_SKILL).toContain('./sha.sh check');
    });

    it('background 只留给真长活（起服务 / 会离开的超长跑 / 跨轮次）', async () => {
        expect(JOB_SKILL).toContain('background: true');
        expect(JOB_SKILL).toContain('staging');
        expect(JOB_SKILL).toContain('跨轮次');
    });

    it('不重复 bash/job 工具描述里已有的运维动作（别轮询 / 查状态 / 取输出）', async () => {
        expect(JOB_SKILL).not.toContain('别轮询');
        expect(JOB_SKILL).not.toContain('插话叫醒你');
        expect(JOB_SKILL).not.toContain('查状态');
    });
});
