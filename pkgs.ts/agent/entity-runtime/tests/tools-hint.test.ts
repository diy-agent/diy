// tools-hint.test.ts —— system `tools:` 段只放工具描述里没有的东西（2026-12-17 去重）
//
// 工具 description 已经在 wire 的 `tools` 字段里（u31 触发句前置）；system 里再摆一遍
// files / journal / ask / run_code / vision（有视觉模型时）就是第二层同义描述。
// 这里钉住：该去的一直不在，该留的（workItems 提醒 / a2ui 协议 / jobs 判据 / 无视觉模型告知）仍在。

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { bundledSkillsDir } from '@diy-agent/skills';
import { chatToolsHint } from '../src/bot-runtime';
import { LEDGER_SHAPE } from '../src/workItems-remind';

// Work #325 u1：规则全文搬到内置技能（system 只剩极短引用）
const WORKITEMS_SKILL = readFileSync(join(bundledSkillsDir(), 'diy-agent-workitems', 'SKILL.md'), 'utf-8');

const base = {
    chatType: 'task',
    remindMode: { prompt: true, envelope: true, tool: true },
    jobsEnabled: true,
    visionAvailable: true,
};

describe('chatToolsHint（system.tools 去重）', () => {
    it('不再重复工具 description 里已有的主题（files / journal / ask / run_code / vision）', async () => {
        const hint = chatToolsHint(base);
        expect(Object.keys(hint)).not.toContain('files');
        expect(Object.keys(hint)).not.toContain('journal');
        expect(Object.keys(hint)).not.toContain('ask');
        expect(Object.keys(hint)).not.toContain('run_code');
        expect(Object.keys(hint)).not.toContain('vision');
    });

    it('任务房间的 workItems 提醒只剩极短引用；全文在内置技能 diy-agent-workitems', async () => {
        const hint = chatToolsHint(base);
        expect(hint['workItems']).toContain('diy-agent-workitems');
        expect(hint['workItems']).not.toContain(LEDGER_SHAPE);
        expect(hint['workItems']).not.toContain('地址');
        expect(WORKITEMS_SKILL).toContain('先看账本再回答');
        expect(WORKITEMS_SKILL).toContain('地址');
        expect(WORKITEMS_SKILL).toContain('寿命');
    });

    it('没有视觉模型时仍然明说（动态事实，工具描述里写不出）', async () => {
        const hint = chatToolsHint({ ...base, visionAvailable: false });
        expect(hint['vision']).toContain('当前没有可用视觉模型');
    });

    it('非任务房间不带 workItems 提醒；jobs 只有开作业账本时才给；a2ui 一直在', async () => {
        const hint = chatToolsHint({ ...base, chatType: 'project', jobsEnabled: false });
        expect(hint['workItems']).toBeUndefined();
        expect(hint['jobs']).toBeUndefined();
        expect(hint['a2ui']).toContain('a2ui');
    });
});
