# diy 内置技能（随 npm 包发布）

这里放**跟着 `@diy-agent/skills` 一起发布**的技能 —— 装了 diy / 用了 Agent SDK 就自带的那些（dsh 把它叫 `bundled`）。

- 目录约定与项目 / 全局完全一样：`<名>/SKILL.md`，yaml 头写 `name` + `description`
- 命名约定：**所有提供给用户的技能统一加 `diy-agent-` 前缀**（如 `diy-agent-a2ui`）
- 优先级 **rank 400（最低）**：chain 近处（100）> 全局 `~/.agents/skills`（200）> custom（300）> 内置（400）
- 只读：用户改不了，要改就提 PR；个人的实验性技能放项目或全局；app / Agent SDK 自己的技能放 customDirs
- ⚠ 本目录进 `package.json` 的 `files`，否则发布会漏

为什么要有这一层：diy 自己的用法（比如 `/skills:<名>`、`skill` 工具、工作流的固定套路）
该随版本走，而不是要求每个用户自己 `npx skills add`。

完整设计见 dev 仓 `docs/plans/2026-12-30-skills-custom-chain.md`（2026-12-30 用户裁定 custom+chain）。
