// install.test.ts —— 内置 skill 自动安装 / 版本同步（Work #325 u2）。
//
// 判据：
//   I1 装到 `<home>/.agents/skills/`（可被 catalog 当 custom 目录扫到）+ 清单落盘
//   I2 二次更新覆盖用户改动；新版本删掉的旧内置技能从用户目录清掉
//   I3 Windows 文件锁：rename 遇 EPERM 重试，不被占用挡成安装失败
//   I4 多源根（app 工具类 skills + 包内置）都装；靠前的根先胜
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
    createSkillCatalog,
    diyInstalledSkillsDir,
    installBundledSkills,
    installManifestPath,
    readFrontmatter,
} from '../src/index.js';

describe('installBundledSkills', () => {
    let root: string;

    const write = (file: string, text: string): void => {
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, text, 'utf-8');
    };
    const seedSkill = (skillsDir: string, dirName: string, extra = ''): string => {
        const text = `---\nname: ${dirName}\ndescription: ${dirName} 的说明\n${extra}---\n\n# ${dirName}\n正文\n`;
        write(join(skillsDir, dirName, 'SKILL.md'), text);
        return text;
    };

    beforeEach(() => {
        root = mkdtempSync(join(tmpdir(), 'skills-install-'));
    });
    afterEach(() => {
        rmSync(root, { recursive: true, force: true });
    });

    it('I1 装到 <home>/.agents/skills/，能被 catalog 当 custom 目录扫到', async () => {
        const home = join(root, 'diyhome');
        const bundled = join(root, 'bundled');
        seedSkill(bundled, 'diy-agent-guard');
        write(join(bundled, 'diy-agent-guard', 'references', 'note.md'), '补充说明');

        const result = await installBundledSkills({
            home,
            roots: [bundled],
            version: '0.5.0',
            now: () => 1000,
        });
        expect(result.dir).toBe(diyInstalledSkillsDir(home));
        expect(result.installed).toEqual(['diy-agent-guard']);
        expect(result.updated).toEqual(['diy-agent-guard']);
        expect(result.removed).toEqual([]);
        expect(readFileSync(join(result.dir, 'diy-agent-guard', 'SKILL.md'), 'utf-8')).toContain('正文');
        expect(readFileSync(join(result.dir, 'diy-agent-guard', 'references', 'note.md'), 'utf-8')).toBe(
            '补充说明',
        );
        expect(JSON.parse(readFileSync(installManifestPath(home), 'utf-8'))).toEqual({
            version: '0.5.0',
            installed: ['diy-agent-guard'],
            at: 1000,
        });

        const catalog = createSkillCatalog({
            cwd: join(root, 'repo'),
            globalRoot: join(root, 'global'),
            stopAt: root,
            bundledRoots: [],
            customDirs: [result.dir],
        });
        expect(catalog.list().map((item) => item.name)).toEqual(['diy-agent-guard']);
        expect(catalog.list()[0]!.source).toBe('custom');
    });

    it('I2 二次更新覆盖用户改动；新版本移除的旧技能从用户目录清掉；内容没变不重写', async () => {
        const home = join(root, 'diyhome');
        const bundled = join(root, 'bundled');
        seedSkill(bundled, 'diy-agent-guard');
        seedSkill(bundled, 'diy-agent-old');
        await installBundledSkills({ home, roots: [bundled], version: '0.5.0' });

        // 用户改了已安装的文件
        const guardFile = join(diyInstalledSkillsDir(home), 'diy-agent-guard', 'SKILL.md');
        writeFileSync(guardFile, '用户改过的内容', 'utf-8');

        // 新版本：guard 内容更新；old 删掉；新增 new
        seedSkill(bundled, 'diy-agent-guard', 'version: 2\n');
        rmSync(join(bundled, 'diy-agent-old'), { recursive: true, force: true });
        seedSkill(bundled, 'diy-agent-new');
        const second = await installBundledSkills({ home, roots: [bundled], version: '0.5.1' });
        expect(second.updated).toEqual(['diy-agent-guard', 'diy-agent-new']);
        expect(second.removed).toEqual(['diy-agent-old']);
        expect(readFileSync(guardFile, 'utf-8')).toContain('version: 2');
        expect(readFileSync(guardFile, 'utf-8')).not.toContain('用户改过的内容');
        expect(JSON.parse(readFileSync(installManifestPath(home), 'utf-8')).installed).toEqual([
            'diy-agent-guard',
            'diy-agent-new',
        ]);

        // 第三次（同版本、内容相同）：全部 unchanged，不再重写
        const third = await installBundledSkills({ home, roots: [bundled], version: '0.5.1' });
        expect(third.unchanged).toEqual(['diy-agent-guard', 'diy-agent-new']);
        expect(third.updated).toEqual([]);
    });

    it('I3 Windows 文件锁：rename 第一次 EPERM → 重试后照常覆盖成功', async () => {
        const home = join(root, 'diyhome');
        const bundled = join(root, 'bundled');
        seedSkill(bundled, 'diy-agent-guard');
        await installBundledSkills({ home, roots: [bundled], version: '0.5.0' });

        // 改内置内容 → 需要覆盖写已存在的目标文件
        seedSkill(bundled, 'diy-agent-guard', 'version: 2\n');
        let failed = 0;
        const sleeps: number[] = [];
        const result = await installBundledSkills({
            home,
            roots: [bundled],
            version: '0.5.1',
            deps: {
                renameSync: (from, to) => {
                    if (failed === 0) {
                        failed += 1;
                        const error = new Error('busy') as NodeJS.ErrnoException;
                        error.code = 'EPERM';
                        throw error;
                    }
                    renameSync(from, to);
                },
                sleep: async (ms) => {
                    sleeps.push(ms);
                },
            },
        });
        expect(failed).toBe(1);
        expect(sleeps.length).toBeGreaterThan(0);
        expect(result.updated).toEqual(['diy-agent-guard']);
        expect(readFileSync(join(diyInstalledSkillsDir(home), 'diy-agent-guard', 'SKILL.md'), 'utf-8')).toContain(
            'version: 2',
        );
    });

    it('I4 多源根：app 工具类 skills + 包内置都装；同相对路径靠前的根先胜', async () => {
        const home = join(root, 'diyhome');
        const appSkills = join(root, 'app', 'skills');
        const bundled = join(root, 'bundled');
        seedSkill(appSkills, 'diy-agent-tool');
        seedSkill(bundled, 'diy-agent-guard');
        seedSkill(bundled, 'diy-agent-tool');

        const result = await installBundledSkills({
            home,
            roots: [appSkills, bundled],
            version: '0.5.0',
        });
        expect(result.installed).toEqual(['diy-agent-guard', 'diy-agent-tool']);
        // 同名技能取靠前的根（app 版本）
        expect(readFileSync(join(result.dir, 'diy-agent-tool', 'SKILL.md'), 'utf-8')).toContain(
            'name: diy-agent-tool',
        );
    });

    it('auto-mount 扩展字段：frontmatter 声明 true 才自动挂载（缺省 false）', () => {
        const skillsDir = join(root, 'skills');
        const writeSkill = (name: string, extra: string): void => {
            write(
                join(skillsDir, name, 'SKILL.md'),
                `---\nname: ${name}\ndescription: 说明\n${extra}---\n\n正文\n`,
            );
        };
        writeSkill('auto-on', 'auto-mount: true\n');
        writeSkill('auto-off', 'auto-mount: false\n');
        writeSkill('auto-default', '');
        const catalog = createSkillCatalog({
            cwd: join(root, 'repo'),
            globalRoot: join(root, 'global'),
            stopAt: root,
            bundledRoots: [],
            customDirs: [skillsDir],
        });
        const byName = new Map(catalog.list().map((item) => [item.name, item]));
        expect(byName.get('auto-on')!.autoMount).toBe(true);
        expect(byName.get('auto-off')!.autoMount).toBe(false);
        expect(byName.get('auto-default')!.autoMount).toBe(false);
        // frontmatter 本身仍按扁平 key 读出
        expect(
            readFrontmatter(`---\nname: x\nauto-mount: true\n---\n`),
        ).toMatchObject({ 'auto-mount': 'true' });
    });
});
