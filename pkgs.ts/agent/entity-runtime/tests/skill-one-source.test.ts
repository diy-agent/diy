// tests/skill-one-source.test.ts —— 技能清单一份真源（#25）
//
// 之前的问题：`skill` 工具硬编码 `~/.agents`，而 context 的 skills 节读
// `opts.skillsRoot` —— 房间配了自定义根时，列表里有、工具说没有。
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { bundledSkillsDir } from '@diy-agent/skills';

import { createChatContext, skillCatalogOf } from '../src/system-context';
import { skillLookupOf } from '../src/skill-lookup';

const home = mkdtempSync(join(tmpdir(), 'skill-one-'));
const skillsRoot = join(home, 'agents');
const cwd = join(home, 'repo');
mkdirSync(cwd, { recursive: true });

/** 技能名是否出现在 `vars.skills` 的 map 里（形如 `    alpha: "说明"`） */
const hasSkill = (text: string, name: string): boolean => new RegExp(`"${name}":`).test(text);

function seed(name: string, desc: string, extra = ''): void {
    const dir = join(skillsRoot, 'skills', name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${desc}\n${extra}---\n\n正文\n`);
}
seed('alpha', '第一个技能');
seed('beta', '第二个技能');

describe('技能清单一份真源（#25）', () => {
    it('自定义 skillsRoot 下：context 列表与 skill 工具看到同一批名字', async () => {
        const spec = { id: 'proj:p-1', type: 'project', data: {} as Record<string, unknown> };
        const text = createChatContext({ spec, cwd, skillsRoot }).open().system;

        const listed = ['alpha', 'beta'].filter((name) => hasSkill(text, name));
        expect(listed).toEqual(['alpha', 'beta']);

        // 工具侧读同一个 skillsRoot（缺省是 ~/.agents —— 正是之前分叉的地方）
        // 另带随包发布的 bundled 技能（bundled 层，rank 400；名单随包变，动态取）
        const bundled = readdirSync(bundledSkillsDir())
            .filter((n) => existsSync(join(bundledSkillsDir(), n, 'SKILL.md')))
            .sort();
        const lookup = skillLookupOf(skillCatalogOf(cwd, skillsRoot));
        expect(lookup.names()).toEqual(['alpha', 'beta', ...bundled]);
        expect(lookup.find('alpha')?.location).toBe(join(skillsRoot, 'skills', 'alpha', 'SKILL.md'));
    });

    it('disable-model-invocation: true ⇒ 不进索引、工具也找不到（#26）', async () => {
        seed('hidden', '模型不可调的技能', 'disable-model-invocation: true\n');
        // 先刷新一次，确保断言的是「过滤」而不是「缓存没更新」
        skillCatalogOf(cwd, skillsRoot).refresh();

        const spec = { id: 'proj:p-1', type: 'project', data: {} as Record<string, unknown> };
        const text = createChatContext({ spec, cwd, skillsRoot }).open().system;
        expect(hasSkill(text, 'hidden')).toBe(false);
        expect(hasSkill(text, 'alpha')).toBe(true); // 可调的那些照常在

        const lookup = skillLookupOf(skillCatalogOf(cwd, skillsRoot));
        expect(lookup.find('hidden')).toBeNull();
        expect(lookup.names()).not.toContain('hidden');
    });

    it('缺省根与自定义根互不串味：不传 skillsRoot 时看不到上面那两个技能', async () => {
        const lookup = skillLookupOf(skillCatalogOf(cwd, join(home, 'empty-agents')));
        expect(lookup.names()).not.toContain('alpha');
    });

    it('customDirs 透传到 context 列表与 skill 工具同源（rank 300，低于全局链）', async () => {
        const customDir = join(home, 'custom-skills');
        const dir = join(customDir, 'custom-only');
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'SKILL.md'), '---\nname: custom-only\ndescription: 自定义目录里的技能\n---\n\n正文\n');
        skillCatalogOf(cwd, skillsRoot, [customDir]).refresh();

        const spec = { id: 'proj:p-1', type: 'project', data: {} as Record<string, unknown> };
        const text = createChatContext({ spec, cwd, skillsRoot, customDirs: [customDir] }).open().system;
        expect(hasSkill(text, 'custom-only')).toBe(true);

        const lookup = skillLookupOf(skillCatalogOf(cwd, skillsRoot, [customDir]));
        expect(lookup.names()).toContain('custom-only');
        expect(lookup.find('custom-only')?.location).toBe(join(customDir, 'custom-only', 'SKILL.md'));

        // 不传 customDirs 的同一 cwd 看不到它（缓存 key 含 customDirs，不串味）
        const plain = skillLookupOf(skillCatalogOf(cwd, skillsRoot));
        expect(plain.names()).not.toContain('custom-only');
    });
});
