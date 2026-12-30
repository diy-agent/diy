// skills-config.test.ts —— diy.yaml 的 `skills.customDirs` 解析（custom 层，rank 300）。
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { customSkillDirsOf } from '../src/skills-config';

describe('customSkillDirsOf', () => {
    let root: string;
    let project: string;

    beforeEach(() => {
        root = mkdtempSync(join(tmpdir(), 'diy-skills-config-'));
        project = join(root, 'proj');
        mkdirSync(project, { recursive: true });
    });
    afterEach(() => {
        rmSync(root, { recursive: true, force: true });
    });

    it('没有 diy.yaml ⇒ 空列表', () => {
        expect(customSkillDirsOf(project)).toEqual([]);
    });

    it('相对路径按项目目录解析；~ 展开；无 skills.customDirs ⇒ 空', () => {
        writeFileSync(
            join(project, 'diy.yaml'),
            [
                'project:',
                '  name: test',
                'skills:',
                '  customDirs:',
                '    - ./skills',
                '    - ~/my-skills',
                '    - /abs/skills',
            ].join('\n'),
            'utf8',
        );
        expect(customSkillDirsOf(project)).toEqual([
            join(project, 'skills'),
            join(homedir(), 'my-skills'),
            '/abs/skills',
        ]);
    });

    it('非数组 / 非字符串项被忽略；坏 yaml 不抛错', () => {
        writeFileSync(join(project, 'diy.yaml'), 'skills:\n  customDirs: not-array\n', 'utf8');
        expect(customSkillDirsOf(project)).toEqual([]);
        writeFileSync(join(project, 'diy.yaml'), 'skills:\n  customDirs:\n    - 42\n    - ""\n    - ./ok\n', 'utf8');
        expect(customSkillDirsOf(project)).toEqual([join(project, 'ok')]);
        writeFileSync(join(project, 'diy.yaml'), 'skills: [unclosed\n', 'utf8');
        expect(customSkillDirsOf(project)).toEqual([]);
    });

    it('diy.yaml 改了（mtime / 大小变）⇒ 重新读，不用旧缓存', async () => {
        writeFileSync(join(project, 'diy.yaml'), 'skills:\n  customDirs:\n    - ./a\n', 'utf8');
        expect(customSkillDirsOf(project)).toEqual([join(project, 'a')]);
        writeFileSync(join(project, 'diy.yaml'), 'skills:\n  customDirs:\n    - ./bb\n', 'utf8');
        expect(customSkillDirsOf(project)).toEqual([join(project, 'bb')]);
    });

    it('app 自带技能目录存在时排最前（并去重）', () => {
        const appSkills = join(root, 'app-skills');
        writeFileSync(join(project, 'diy.yaml'), 'skills:\n  customDirs:\n    - ./skills\n', 'utf8');
        // 目录不存在 ⇒ 不加入
        expect(customSkillDirsOf(project, appSkills)).toEqual([join(project, 'skills')]);
        mkdirSync(appSkills, { recursive: true });
        expect(customSkillDirsOf(project, appSkills)).toEqual([appSkills, join(project, 'skills')]);
        // 与配置里的重复项只留一份
        writeFileSync(
            join(project, 'diy.yaml'),
            `skills:\n  customDirs:\n    - ${JSON.stringify(appSkills)}\n    - ./skills\n`,
            'utf8',
        );
        expect(customSkillDirsOf(project, appSkills)).toEqual([appSkills, join(project, 'skills')]);
    });

    it('支持 ~/ 形态的项目目录', () => {
        const dir = customSkillDirsOf(`~/nonexistent-dir-${Date.now()}`);
        expect(dir).toEqual([]);
    });
});
