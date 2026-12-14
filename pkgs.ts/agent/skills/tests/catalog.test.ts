// catalog：三源 + rank + 缓存（2026-12-12 用户裁「不要每次现查文件」的判据在这里）。
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { bundledSkillsDir, createSkillCatalog, skillRoots } from '../src/index.js';

describe('SkillCatalog', () => {
    let root: string;

    const write = (file: string, text: string): void => {
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, text, 'utf-8');
    };
    const skill = (dir: string, name: string, desc: string, extra = ''): void => {
        write(join(dir, name, 'SKILL.md'), `---\nname: ${name}\ndescription: ${desc}\n${extra}---\n\n# ${name}\n`);
    };

    beforeEach(() => {
        root = mkdtempSync(join(tmpdir(), 'skills-catalog-'));
    });
    afterEach(() => {
        rmSync(root, { recursive: true, force: true });
    });

    const catalogOf = (overrides: Partial<Parameters<typeof createSkillCatalog>[0]> = {}) =>
        createSkillCatalog({
            cwd: join(root, 'repo'),
            globalRoot: join(root, 'global'),
            stopAt: root,
            ...overrides,
        });

    it('重复 list() 不再扫盘（每步只读内存）', () => {
        skill(join(root, 'global', 'skills'), 'aaa', '全局的');
        mkdirSync(join(root, 'repo'), { recursive: true });
        const catalog = catalogOf();

        const first = catalog.list();
        expect(first.map((s) => s.name)).toEqual(['aaa']);
        expect(catalog.stats().scans).toBe(1);

        for (let i = 0; i < 20; i += 1) catalog.list();
        expect(catalog.stats().scans).toBe(1);
    });

    it('invalidate() 之后的下一次 list() 才重扫（事件不当场扫）', () => {
        const globalSkills = join(root, 'global', 'skills');
        skill(globalSkills, 'aaa', '全局的');
        mkdirSync(join(root, 'repo'), { recursive: true });
        const catalog = catalogOf();
        expect(catalog.list()).toHaveLength(1);

        skill(globalSkills, 'bbb', '新装的');
        catalog.invalidate();
        // 置脏本身不扫
        expect(catalog.stats().scans).toBe(1);
        expect(catalog.list().map((s) => s.name)).toEqual(['aaa', 'bbb']);
        expect(catalog.stats().scans).toBe(2);
    });

    it('定时兜底：间隔到点后的下一次读顺手重扫', () => {
        let clock = 1_000;
        const globalSkills = join(root, 'global', 'skills');
        skill(globalSkills, 'aaa', '全局的');
        mkdirSync(join(root, 'repo'), { recursive: true });
        const catalog = catalogOf({ rescanIntervalMs: 30_000, now: () => clock });

        expect(catalog.list()).toHaveLength(1);
        skill(globalSkills, 'bbb', '没发事件的新技能');

        clock += 10_000;
        expect(catalog.list()).toHaveLength(1); // 还没到点：只读内存
        expect(catalog.stats().scans).toBe(1);

        clock += 30_000;
        expect(catalog.list()).toHaveLength(2); // 到点：顺手重扫
        expect(catalog.stats().scans).toBe(2);
    });

    it('rescanIntervalMs <= 0 = 永不自动重扫（只认 invalidate / refresh）', () => {
        const globalSkills = join(root, 'global', 'skills');
        skill(globalSkills, 'aaa', '全局的');
        mkdirSync(join(root, 'repo'), { recursive: true });
        const catalog = catalogOf({ rescanIntervalMs: 0, now: () => 10 ** 12 });

        catalog.list();
        skill(globalSkills, 'bbb', '没发事件的新技能');
        expect(catalog.list()).toHaveLength(1);
        expect(catalog.refresh()).toHaveLength(2);
    });

    it('rank：项目 > 内置 > 全局，同名只有赢家，输家进诊断', () => {
        skill(join(root, 'global', 'skills'), 'same', '全局版本');
        skill(join(root, 'repo', '.agents', 'skills'), 'same', '项目版本');
        skill(join(root, 'bundled'), 'same', '内置版本');
        skill(join(root, 'bundled'), 'only-bundled', '只有内置有');
        skill(join(root, 'global', 'skills'), 'only-global', '只有全局有');

        const catalog = catalogOf({ bundledRoots: [join(root, 'bundled')] });
        const items = catalog.list();

        expect(items.find((s) => s.name === 'same')!.desc).toBe('项目版本');
        expect(items.find((s) => s.name === 'same')!.source).toBe('project');
        // 内置压过全局
        skill(join(root, 'global', 'skills'), 'mid', '全局版本');
        skill(join(root, 'bundled'), 'mid', '内置版本');
        catalog.invalidate();
        expect(catalog.list().find((s) => s.name === 'mid')!.source).toBe('bundled');

        const shadowed = catalog.diagnostics().filter((d) => d.kind === 'shadowed');
        expect(shadowed.some((d) => d.name === 'same')).toBe(true);
    });

    it('worktree 里也能看见主仓的项目技能（.git 是文件 → 反推主仓根）', () => {
        const main = join(root, 'main');
        const wt = join(main, 'wt');
        write(join(main, '.git', 'worktrees', 'wt', 'HEAD'), 'ref: refs/heads/x\n');
        write(join(wt, '.git'), `gitdir: ${join(main, '.git', 'worktrees', 'wt')}\n`);
        skill(join(main, '.agents', 'skills'), 'main-only', '主仓的');
        skill(join(wt, '.agents', 'skills'), 'wt-only', 'worktree 的');
        skill(join(main, '.agents', 'skills'), 'same', '主仓版本');
        skill(join(wt, '.agents', 'skills'), 'same', 'worktree 版本');

        const catalog = createSkillCatalog({ cwd: wt, globalRoot: join(root, 'global'), stopAt: root });
        const names = catalog.list().map((s) => s.name);
        expect(names).toContain('main-only');
        expect(names).toContain('wt-only');
        // 同 rank 时更近的（worktree 自己）胜
        expect(catalog.list().find((s) => s.name === 'same')!.desc).toBe('worktree 版本');
        // 主仓根排在 worktree 链之前（优先级更低）
        const projectRoots = skillRoots({ cwd: wt, globalRoot: join(root, 'global'), stopAt: root })
            .filter((r) => r.source === 'project')
            .map((r) => r.dir);
        expect(projectRoots[0]).toBe(join(main, '.agents', 'skills'));
    });

    it('单文件技能（<名>.md）也收；缺 description 的记诊断且不进清单', () => {
        const globalSkills = join(root, 'global', 'skills');
        write(join(globalSkills, 'flat.md'), '---\nname: flat\ndescription: 单文件的\n---\n\n# flat\n');
        write(join(globalSkills, 'broken.md'), '---\nname: broken\n---\n\n# broken\n');
        mkdirSync(join(root, 'repo'), { recursive: true });

        const catalog = catalogOf();
        expect(catalog.list().map((s) => s.name)).toEqual(['flat']);
        expect(catalog.list()[0]!.baseDir).toBe(globalSkills);
        expect(catalog.diagnostics().some((d) => d.kind === 'missing-description')).toBe(true);
    });

    it('invocation：disable-model-invocation / user-invocable 两个开关都读', () => {
        const globalSkills = join(root, 'global', 'skills');
        skill(globalSkills, 'module-only', '只给模型', 'disable-model-invocation: false\nuser-invocable: false\n');
        skill(globalSkills, 'user-only', '只给人', 'disable-model-invocation: true\n');
        skill(globalSkills, 'both', '两边都行');
        mkdirSync(join(root, 'repo'), { recursive: true });

        const items = catalogOf().list();
        const find = (name: string) => items.find((s) => s.name === name)!;
        expect(find('module-only').invocation).toEqual({ modelInvocable: true, userInvocable: false });
        expect(find('user-only').invocation).toEqual({ modelInvocable: false, userInvocable: true });
        expect(find('both').invocation).toEqual({ modelInvocable: true, userInvocable: true });
    });

    it('缺省就带着 diy 内置那一层（rank 400，随包发布；最弱，用户可覆盖）', () => {
        // 内置目录 = `<包根>/skills`：src 与发布后的 dist 往上都是包根
        expect(bundledSkillsDir()).toBe(join(import.meta.dirname, '..', 'skills'));
        const bundled = skillRoots({ cwd: join(root, 'repo'), globalRoot: join(root, 'global') }).filter(
            (r) => r.source === 'bundled',
        );
        expect(bundled).toHaveLength(1);
        expect(bundled[0]!.rank).toBe(400);
        // 用户可以显式换掉（测试 / 受管环境）
        const custom = skillRoots({ cwd: root, bundledRoots: [join(root, 'b')] }).filter((r) => r.source === 'bundled');
        expect(custom.map((r) => r.dir)).toEqual([join(root, 'b')]);
    });

    it('get(name) 走同一份缓存', () => {
        skill(join(root, 'global', 'skills'), 'aaa', '全局的');
        mkdirSync(join(root, 'repo'), { recursive: true });
        const catalog = catalogOf();
        expect(catalog.get('aaa')?.desc).toBe('全局的');
        expect(catalog.get('nope')).toBeUndefined();
        expect(catalog.stats().scans).toBe(1);
    });
});
