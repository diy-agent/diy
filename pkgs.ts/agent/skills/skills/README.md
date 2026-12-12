# diy 内置技能（随 npm 包发布）

这里放**跟着 `@diy-agent/skills` 一起发布**的技能 —— 装了 diy 就自带的那些（dsh 把它叫 `bundled`）。

- 目录约定与项目 / 全局完全一样：`<名>/SKILL.md`，yaml 头写 `name` + `description`
- 优先级 **rank 200**：项目（100）能覆盖它，它压过全局 `~/.agents/skills`（300）
- 只读：用户改不了，要改就提 PR；个人的实验性技能放项目或全局
- ⚠ 本目录进 `package.json` 的 `files`，否则发布会漏

为什么要有这一层：diy 自己的用法（比如 `/skills:<名>`、`skill` 工具、工作流的固定套路）
该随版本走，而不是要求每个用户自己 `npx skills add`。
