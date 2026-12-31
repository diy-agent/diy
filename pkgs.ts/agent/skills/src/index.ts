// skills —— 从各级 `.agents/skills/` 收集技能清单。
//
// ── 为什么单独成包（2026-11-06 用户裁）──
//   「skill 单独弄个 pkg，先写一个测试加载看看，应该也是一个 provider」
//
// 它是**业界共享规范目录**，不是 diy 自创的格式：`~/.agents/skills/<名>/SKILL.md`，
// 每个 SKILL.md 带 yaml 头（`name` + `description`，description 里写"触发词"）。
//
// ── 2026-12-12 起：这里只做**转出**，取值层搬进 catalog.ts ──
//   原先 `skillsOf()` 是在 assemble 的同步路径上现扫盘；用户要求「不要每次现查文件，
//   用定时扫缓存 / watch」。于是：
//     · catalog.ts  = chain + custom（+ global / bundled）+ rank + **缓存**（`createSkillCatalog`）
//     · frontmatter.ts = 头部解析
//   长期持有的宿主用 `createSkillCatalog({ cwd, ... }).list()`，每步只读内存；
//   `skillsOf()` 保留给「现在就要一份」的一次性调用（不缓存）。
//
// 两者都必须**只取头部**：正文按需 `cat` / `read`，全量进 system 会吃光窗口。

export {
    bundledSkillsDir,
    createSkillCatalog,
    skillRoots,
    skillsOf,
    type SkillCatalog,
    type SkillCatalogOptions,
    type SkillCatalogStats,
    type SkillDiagnostic,
    type SkillInvocation,
    type SkillItem,
    type SkillRoot,
    type SkillSource,
} from './catalog.js';
export { readBody, readFrontmatter } from './frontmatter.js';
export {
    diyInstalledSkillsDir,
    installBundledSkills,
    installManifestPath,
    isInsideDir,
    type InstallBundledSkillsOptions,
    type InstallBundledSkillsResult,
    type InstallDeps,
} from './install.js';
export * from './provider.js';
