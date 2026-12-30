// tests/skill-tool.test.ts —— `skill` 工具（#24 第二步）：名字 → 正文 + location
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { createSkillCatalog } from '@diy-agent/skills';

import { skillLookupOf } from '../src/skill-lookup';
import { skillTool } from '../../chat-tools/src/skills';

const root = mkdtempSync(join(tmpdir(), 'skill-tool-'));
const globalRoot = join(root, 'agents');
const dir = join(globalRoot, 'skills', 'demo');
mkdirSync(dir, { recursive: true });
const file = join(dir, 'SKILL.md');
writeFileSync(file, '---\nname: demo\ndescription: 演示用技能\n---\n\n正文第一行\n');

const lookup = skillLookupOf(createSkillCatalog({ cwd: root, globalRoot, bundledRoots: [] }));

/** ai sdk 的 execute 签名带第二个参数，测试里不关心 */
type Exec = (input: { name: string }, opts: never) => Promise<Record<string, unknown>>;

describe('skill 工具：名字 → 正文 + location', () => {
    it('命中：正文已剥 frontmatter，location 指向真文件', async () => {
        const out = await (skillTool(lookup).execute as unknown as Exec)({ name: 'demo' }, {} as never);
        expect(out['ok']).toBe(true);
        expect(out['content']).toContain('正文第一行');
        expect(out['content']).not.toContain('description:'); // frontmatter 不进正文
        expect(out['location']).toBe(file);
    });

    it('没这个技能：不抛，给候选清单', async () => {
        const out = await (skillTool(lookup).execute as unknown as Exec)({ name: 'nope' }, {} as never);
        expect(out['ok']).toBe(false);
        expect(out['candidates']).toContain('demo');
    });

    it('名字查找不靠路径：catalog 各层去重后只有赢家', async () => {
        expect(lookup.names()).toEqual(['demo']);
        expect(lookup.find('demo')?.location).toBe(file);
        expect(lookup.find('missing')).toBeNull();
    });
});
