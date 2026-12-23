# 文档规范（docs）

> 主题：写下来的东西怎么标状态、怎么带数字、怎么避免两处口径。
> 实现细节见 `scripts/check-docs.mjs` 与 `scripts/check-specs.mts` 头注。
> 总纲见 [`README.md`](./README.md)。

## doc-status：文档必须有状态行

**判据**：`docs/plans/*.md` 开篇引用块必须有 `> 状态：草稿 | 候选 | 定稿`（存量按
`scripts/docs-status-baseline.txt` 棘轮豁免，只许减）。
→ 2026-12-16 曾把 `docs/plans/` 全部迁出到 `~/.diy/docs-archive/plans/`；之后新方案又写回本目录（2026-12-20 时点 9 篇，判据照常生效）。新方案可写任务会话目录或 `docs/plans/`；定稿规范才进 `docs/standards/`。

**为什么**：2026-11-28 真事故 —— 一份标着「唯一口径」的确认稿把三个来自不同表、不同时刻的数字当事实
（41 / 46 / 34，真实是 45 任务房 / 50 领域对象 / 48 行），迁移按它排会漏 10 个房。而那份稿是从分支 worktree
里的一份 HTML 抄过来的：两份都像定稿，谁也没说自己是草稿。

**三档的用法**：
- `草稿` —— 还在讨论，只活在工作区/分支，随时可推翻
- `候选` —— 结论定了、等确认，可以引用但要说「候选」
- `定稿` —— 口径，进 main 并被索引收录

**正例**：`> 状态：定稿 · 本目录是代码层面开发规范的真源。`
**反例**：不写状态，正文里自称「以此为准」。

**怎么查**：`./sha.sh standards doc-status`（`--list` 透传逐篇列状态）。

## doc-numbers：数字必须带出处

**判据**（两条）：

1. 文档里的库表数字用 `<!-- stats:x -->` 块**生成**（`./sha.sh doc-stats <file>`），不手写；
   stats 块要与库里重算结果一致，不一致 = 数字过期。
2. stats 块之外的手抄断言（`45 个任务房` / `48 行`）总数不得超基线。

**为什么**：同一个数字在不同时刻、不同表里是不同的值。手抄之后没人知道它是哪一刻的 —— 而读者会当事实用。

**正例**：`<!-- stats:tasks.total -->` 块由 `doc-stats` 重写。
**反例**：正文写「现在有 45 个任务房」。

**怎么查**：`./sha.sh standards doc-numbers`；数字过期时跑 `./sha.sh doc-stats <file>` 重写。

## spec-index：规范索引不重复、不悬空

**判据**（`~/SPECS.md`）：

- **G1** key 全链唯一（同名中文 key 出现两次 = error）；
- **G2** 每条的真源指针必须能解析（文件 + 英文 key / 任务 + 锚文本 / facts claim）—— 指针悬空 = error；
- **G3** 链上新增、表里没有、且不在 `scripts/specs-unindexed.txt` 基线的 key ⇒ warning（棘轮）。

**为什么**：跨领域规范散在 5 份 AGENTS.md 链上，光靠人记不出「这条是不是已经有了」。而总表只做索引、
正文仍住链文件，所以指针必须是真的（索引撒谎比没有索引更坏）。

**正例**：新规范先写进 `.diy/knowledge/`，再在 `~/SPECS.md` 加一行指针。
**反例**：`~/SPECS.md` 里写「见 `rule/rule#foo`」，而那条已经改名。

**怎么查**：`./sha.sh standards spec-index`。总表缺失（CI / 新机器）⇒ 跳过并提示，不算失败。

## kb-fresh：知识库不陈旧

**判据**（`scripts/check-kb.mjs`，扫仓内 `.diy/knowledge`）：

1. **INDEX 对齐**：`INDEX.md` 的条目行 = 实际 md 文件（缺行 / 幽灵行 = 漂）——改完 kb 要用 `@diy-agent/kb` 的 `writeIndex` 重生成；
2. **出处不悬空**：整行的「（见 <sha>:<path>:<line>）」里 path 必须真存在（仓内相对路径按仓根解析；`~/` 与绝对路径属机器本地状态、CI 上不存在 ⇒ 跳过）；
3. **无旧命令词**：非历史行里不许出现 `./diy.sh` 或旧 `diy <子命令>`（facts/kb/journal/task/agent/…）—— `diy` 客户端已删（#73）。**历史档案**头部明写「历史」或该行明说「旧/已删/不再」的放行。

**为什么**：`diy` 客户端 / diy-app / 多个包已清理，kb 里整片条目还以旧命令、旧路径为「现行」——引用悬空与旧命令会直接误导后来者（本轮清掉 25 篇 + 90 多处旧引用）。
结构（INDEX 对齐 / 出处悬空）与旧命令词都在本脚本里查。

**正例**：`fd .diy/knowledge -e md` / `read .diy/knowledge/rule/rule.md`；旧命名只在历史档案里出现。
**反例**：kb 正文写 `./diy.sh create …`（客户端已删）；删掉条目后不重生成 `INDEX.md`；「（见 pkgs.ts/foo.ts:10）」而文件已改。

**怎么查**：`./sha.sh standards kb-fresh`（`--list` 逐条列违规；`--root ~/.diy/knowledge` 可手动查设备库，均透传）。

> 与 `docs/standards/` 的分工：那份是**跨领域流程/事实**的索引（住家目录、给人 review）；
> 本目录是**代码规范**的真源（住仓里、给机器查）。两者不互相复制 —— 一条代码规范只在 `docs/standards/` 写正文。
