// catalog：chain + custom + rank + 缓存（2026-12-12 用户裁「不要每次现查文件」的判据在这里）。
// 2026-12-30 custom+chain 重构：rank chain 100 < global 200 < custom 300 < bundled 400；
// chain 从 cwd 逐级到 home（不设 git 边界；worktree 不并主仓）。
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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

    // 测试默认关掉真实的包内 bundled 根（里面带着随包发布的 diy-agent-a2ui），
    // 需要测内置层的用例自己传 bundledRoots。
    const catalogOf = (overrides: Partial<Parameters<typeof createSkillCatalog>[0]> = {}) =>
        createSkillCatalog({
            cwd: join(root, 'repo'),
            globalRoot: join(root, 'global'),
            stopAt: root,
            bundledRoots: [],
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

    it('rank：chain 近处 > global > custom > bundled，同名只有赢家，输家进诊断', () => {
        skill(join(root, 'repo', '.agents', 'skills'), 'same', '项目版本');
        skill(join(root, 'global', 'skills'), 'same', '全局版本');
        skill(join(root, 'custom'), 'same', 'custom 版本');
        skill(join(root, 'bundled'), 'same', '内置版本');
        skill(join(root, 'bundled'), 'only-bundled', '只有内置有');
        skill(join(root, 'global', 'skills'), 'only-global', '只有全局有');
        skill(join(root, 'custom'), 'only-custom', '只有 custom 有');

        const catalog = catalogOf({
            bundledRoots: [join(root, 'bundled')],
            customDirs: [join(root, 'custom')],
        });
        const items = catalog.list();

        expect(items.find((s) => s.name === 'same')!.desc).toBe('项目版本');
        expect(items.find((s) => s.name === 'same')!.source).toBe('project');
        expect(items.map((s) => s.name)).toEqual(['only-bundled', 'only-custom', 'only-global', 'same']);

        const shadowed = catalog.diagnostics().filter((d) => d.kind === 'shadowed');
        expect(shadowed.some((d) => d.name === 'same')).toBe(true);

        // global 压过 custom 与 bundled
        const roots = skillRoots({
            cwd: join(root, 'repo'),
            globalRoot: join(root, 'global'),
            stopAt: root,
            bundledRoots: [join(root, 'bundled')],
            customDirs: [join(root, 'custom')],
        });
        expect(roots.filter((r) => r.source === 'bundled').map((r) => r.rank)).toEqual([400]);
        expect(roots.filter((r) => r.source === 'custom').map((r) => r.rank)).toEqual([300]);
        expect(roots.filter((r) => r.source === 'global').map((r) => r.rank)).toEqual([200]);
        expect(roots.filter((r) => r.source === 'project').every((r) => r.rank === 100)).toBe(true);
    });

    it('同名冲突：~/.agents/skills 压过 customDirs 与 bundled；customDirs 压过 bundled', () => {
        skill(join(root, 'global', 'skills'), 'g-vs-c', '全局版本');
        skill(join(root, 'custom'), 'g-vs-c', 'custom 版本');
        skill(join(root, 'bundled'), 'g-vs-c', '内置版本');
        skill(join(root, 'custom'), 'c-vs-b', 'custom 版本');
        skill(join(root, 'bundled'), 'c-vs-b', '内置版本');

        const items = catalogOf({
            bundledRoots: [join(root, 'bundled')],
            customDirs: [join(root, 'custom')],
        }).list();
        expect(items.find((s) => s.name === 'g-vs-c')!.source).toBe('global');
        expect(items.find((s) => s.name === 'c-vs-b')!.source).toBe('custom');
    });

    it('home → cwd 逐级：不依赖 .git，近处同名技能覆盖远处', () => {
        const home = join(root, 'home');
        const deep = join(home, 'a', 'b', 'c');
        mkdirSync(deep, { recursive: true });
        skill(join(home, '.agents', 'skills'), 'home-only', 'home 的');
        skill(join(home, 'a', '.agents', 'skills'), 'a-only', 'a 的');
        skill(join(home, 'a', 'b', '.agents', 'skills'), 'same', 'b 版本');
        skill(join(deep, '.agents', 'skills'), 'same', 'c 版本');

        const catalog = createSkillCatalog({
            cwd: deep,
            globalRoot: join(home, '.agents'),
            stopAt: home,
            bundledRoots: [],
        });
        const items = catalog.list();
        expect(items.find((s) => s.name === 'home-only')?.desc).toBe('home 的');
        expect(items.find((s) => s.name === 'a-only')?.desc).toBe('a 的');
        expect(items.find((s) => s.name === 'same')?.desc).toBe('c 版本');
        // home 那一级的 .agents/skills 与 globalRoot 同一目录：只扫一次（source = global）
        const homeRoots = skillRoots({
            cwd: deep,
            globalRoot: join(home, '.agents'),
            stopAt: home,
            bundledRoots: [],
        }).filter((r) => r.dir === join(home, '.agents', 'skills'));
        expect(homeRoots).toHaveLength(1);
        expect(homeRoots[0]!.source).toBe('global');
    });

    it('cwd 不在 home 之内：只取 cwd 一层，不向上爬到无关目录', () => {
        const outside = join(root, 'elsewhere', 'repo');
        mkdirSync(outside, { recursive: true });
        skill(join(root, 'elsewhere', '.agents', 'skills'), 'parent-skill', '不该被看见');
        skill(join(outside, '.agents', 'skills'), 'own-skill', '自己的');
        const catalog = createSkillCatalog({
            cwd: outside,
            globalRoot: join(root, 'global'),
            stopAt: join(root, 'home'),
            bundledRoots: [],
        });
        expect(catalog.list().map((s) => s.name)).toEqual(['own-skill']);
    });

    it('worktree 不并主仓：只看见自己的链', () => {
        const main = join(root, 'main');
        const wt = join(root, 'wt');
        write(join(main, '.git', 'worktrees', 'wt', 'HEAD'), 'ref: refs/heads/x\n');
        write(join(wt, '.git'), `gitdir: ${join(main, '.git', 'worktrees', 'wt')}\n`);
        skill(join(main, '.agents', 'skills'), 'main-only', '主仓的');
        skill(join(wt, '.agents', 'skills'), 'wt-only', 'worktree 的');
        skill(join(main, '.agents', 'skills'), 'same', '主仓版本');
        skill(join(wt, '.agents', 'skills'), 'same', 'worktree 版本');

        const catalog = createSkillCatalog({
            cwd: wt,
            globalRoot: join(root, 'global'),
            stopAt: root,
            bundledRoots: [],
        });
        const names = catalog.list().map((s) => s.name);
        expect(names).toContain('wt-only');
        expect(names).not.toContain('main-only');
        expect(catalog.list().find((s) => s.name === 'same')!.desc).toBe('worktree 版本');
        // 主仓根不在链上（chain 只走 home → cwd）
        const projectRoots = skillRoots({
            cwd: wt,
            globalRoot: join(root, 'global'),
            stopAt: root,
            bundledRoots: [],
        })
            .filter((r) => r.source === 'project')
            .map((r) => r.dir);
        expect(projectRoots).toContain(join(wt, '.agents', 'skills'));
        expect(projectRoots).not.toContain(join(main, '.agents', 'skills'));
    });

    it('多层级递归：嵌套子目录里的 SKILL.md 也收（如 <根>/diy/diy-use-help/SKILL.md）', () => {
        const globalSkills = join(root, 'global', 'skills');
        skill(join(globalSkills, 'diy', 'diy-use-help'), 'diy-use-help', '嵌套一层的');
        skill(join(globalSkills, 'a', 'b', 'c'), 'deep', '深三层的');
        // 目录里有 SKILL.md 就是技能，不再往下钻（它里面的子目录不算）
        write(join(globalSkills, 'outer', 'SKILL.md'), '---\nname: outer\ndescription: 外层技能\n---\n\n# outer\n');
        write(
            join(globalSkills, 'outer', 'inner', 'SKILL.md'),
            '---\nname: inner\ndescription: 不该被看见\n---\n\n# inner\n',
        );
        // 跳过 . 开头目录与 node_modules
        skill(join(globalSkills, '.hidden'), 'hidden', '隐藏的');
        skill(join(globalSkills, 'node_modules', 'pkg'), 'pkg', 'node_modules 里的');
        mkdirSync(join(root, 'repo'), { recursive: true });

        const names = catalogOf()
            .list()
            .map((s) => s.name);
        expect(names).toEqual(['deep', 'diy-use-help', 'outer']);
    });

    it('递归遇到软链环不死循环', () => {
        const globalSkills = join(root, 'global', 'skills');
        skill(join(globalSkills, 'diy', 'loop-skill'), 'loop-skill', '软链环里的');
        symlinkSync(globalSkills, join(globalSkills, 'diy', 'back'));
        mkdirSync(join(root, 'repo'), { recursive: true });

        const names = catalogOf()
            .list()
            .map((s) => s.name);
        expect(names).toEqual(['loop-skill']);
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
        // 缺省内置目录里有随包发布的 diy-agent-a2ui
        const defaultItems = createSkillCatalog({ cwd: join(root, 'repo'), globalRoot: join(root, 'global') }).list();
        expect(defaultItems.some((s) => s.name === 'diy-agent-a2ui' && s.source === 'bundled')).toBe(true);
    });

    it('customDirs 缺省为空：不传时不扫任何 custom 目录', () => {
        const roots = skillRoots({ cwd: join(root, 'repo'), globalRoot: join(root, 'global'), bundledRoots: [] });
        expect(roots.filter((r) => r.source === 'custom')).toEqual([]);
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
