# RFC 7396 JSON Merge Patch vs RFC 6902 JSON Patch：deepseek-v4.1-flash 哪个更容易理解

> 状态：草稿
>
> 2026-12-26 一次性 LLM 请求实验（批 1）。脚本 `scripts/exp-json-patch.mjs` + 真实上下文快照 `scripts/exp-json-patch.fixture.json`。

## 结论

- **语义层面两者都懂；JSON Patch 零失误，略胜。** 语义探针 132 次：JSON Patch 66/66 全对，Merge Patch 64/66。两次失误都发生在「只报 RFC 名」的条件下：顶层 `{"help": null}` 被当成**整份文档替换**（连 `/vars/identity` 也答成不存在），而不是「删掉根对象里的 help 成员」。补一句规范摘要后两边都是 33/33。
- **真正的天花板不是格式，是「让模型重写整份 ~24KB JSON」的抄写保真度。** 整份重写模式（apply）132 次里完全相等 107（81%）、10 次吐的 JSON 不合法、15 次结果不等；排除与补丁语义无关的抄写漂移（只比受影响子树）后 119/132（90%），两种写法打平（merge 29–30/33，JSON Patch 30/33）。
- **失败形态**：apply 模式下 15 次「wrong」基本是把 24KB 中文长文重写一遍时改坏了无关段落（把 help 段 paraphrase 掉、括号层级错位、截断），补丁语义本身错的只有 3 次（全是「该删的键没删」）。
- **实用建议**：要让模型更新 JSON 上下文，优先 **RFC 6902 JSON Patch**（局部、输出可以很短、不必重发整份大数组），并且**让模型只回答受影响路径**而不是重写整份文档；若用 Merge Patch，要把「`null` = 删除该成员 / 不会整份替换」写明。
- **换 YAML 没用**（批 2 追加实验，见文末）：YAML 也没有自己的 patch 标准；整份重写成功率 79% vs JSON 81%（打平），但输出 token +25%、贵 25%、还多了「带 `/` 的键」被读错的坑。

## 设置

| 项 | 值 |
|---|---|
| 模型 | `deepseek-v4.1-flash`（`fatfatjing@opencode-go`，当前 bot 自己的模型账号），端点 `https://opencode.ai/inference/go/openai/v1/chat/completions` |
| 待更新文档 | **真实 system 上下文快照**（本轮 `turn-my3zxyox` step 1：`tools` / `conventions` / `help` / `vars`，26 KB 文本；vars 里是真实值：skills 26 条、docs 15 条、kb 15 条含 `app/` `chat/` 带斜杠的键、chat.members.list、task、loop…） |
| 用例 | 11 条（见下表），每条各写一份等价的 merge patch 与 JSON patch；除 c9 外两种写法期望结果必须逐字一致（脚本断言） |
| 写法 | `merge` = RFC 7396 JSON Merge Patch；`jsonpatch` = RFC 6902 JSON Patch |
| arm | `rfc-name` 只报 RFC 名字；`spec-brief` 附 2 句规范摘要（含 null 语义、~0/~1 转义） |
| 重复 | 每格 3 次（温度默认，未固定）→ 11×2×2×3 = 132 请求 / 模式 |
| 判分 | 本地实现 RFC 7396 / 6902（附标准向量自检）算期望答案，canonical JSON 深度比较 |
| 两种任务 | **apply**：模型输出更新后的整份文档；**probe**：模型只回答几个探针路径（present/value），输出 ~200 token |
| 花费 | apply $0.966 + probe $0.033（list_cost 合计） |

### 用例（真实路径/真实值）

| id | 考什么 |
|---|---|
| c1 | 嵌套设置 + 新增子对象（`vars.requirements.hint` / 新增 `counts`） |
| c2 | null 删键（删 `vars.requirements.hint`、`vars.loop.mode`） |
| c3 | 数组追加（`vars.chat.members.list` 追加 reviewer：merge 要给整数组，patch 用 `/-`） |
| c4 | 数组按索引删（`/vars/chat/members/list/0` → `[]`） |
| c5 | JSON Pointer `~1` 转义：改键 `vars.kb["app/"]` |
| c6 | JSON Pointer `~1` 转义：删键 `vars.kb["chat/"]` |
| c7 | 新增嵌套对象（`vars.health`） |
| c8 | 多操作（loop 两字段 + docs.standards 长文本） |
| c9 | **null 语义差异**：merge `{"task":{"updated":null}}` = 删键；patch `replace /vars/task/updated null` = 置 null |
| c10 | 顶层字段删除（`help`；merge `{"help":null}` / patch `remove /help`） |
| c11 | 顶层字段整体替换（`conventions`） |

## 结果 1：语义探针（probe）

输出只有 ~200 token，没有长文抄写干扰 —— 这一组测的是「两种格式的语义理解」。

| 写法 | rfc-name | spec-brief |
|---|---|---|
| merge（RFC 7396） | **31/33** | 33/33 |
| jsonpatch（RFC 6902） | **33/33** | 33/33 |

- 逐用例：除 c10 外全部 3/3；c10 `rfc-name merge` 1/3。
- 两次失误原话：`{"answers":[{"path":"/help","present":false},{"path":"/vars/identity","present":false}]}` —— 把 `{"help":null}` 解成「更新后的文档就是 help 没了的那份/整份替换」，于是把没改过的 `/vars/identity` 也判不存在。
- 结论：**两种格式这个模型都理解**；JSON Patch 一次没错；merge 的坑集中在「根级 null / null=删除」这一处，给一句规范摘要即可抹平。

## 结果 2：整份重写（apply）

要求模型输出**更新后的整份文档**（`tools`+`conventions`+`help`+`vars`，约 24 KB）：

| 写法 | rfc-name（完全相等） | spec-brief（完全相等） | rfc-name（只看受影响子树） | spec-brief（只看受影响子树） |
|---|---|---|---|---|
| merge | 25/33 | 29/33 | 29/33 | 30/33 |
| jsonpatch | 25/33 | 28/33 | 30/33 | 30/33 |

- 132 次判定：correct 107 / wrong 15 / unparsable 10。
- 「只看受影响子树」（focus）119/132 = 90%，两写法无显著差异（都在 29–30/33）。
- wrong 的典型差异（都发生在与补丁无关的长文里）：
  - `c3 rfc-name merge #2`：把 help 段一句话抄成「一步都没有价目则缺席」（原文「一步都没价目则缺席」）
  - `c3 spec-brief jsonpatch #3` / `c8`：`/help/vars/type` 多字段、`/notify` 多字段（对象层级抄错位）
  - `c1 spec-brief jsonpatch #3`：顶层多出 `/notify`、`/chat` 字段
- unparsable 10 次：括号层级错位（`}}}...,"vars":{` 这种提前闭合）、一次 `finish_reason=length` 截断。
- 语义错只有 3 次（都属「该删的键没删」）：`c2` ×2（merge / jsonpatch 各一）、`c6` ×1。

## 复跑

```bash
node scripts/exp-json-patch.mjs --mode=probe --repeats=3 --concurrency=8             # 语义探针（~40s、$0.03）
node scripts/exp-json-patch.mjs --mode=apply --repeats=3 --concurrency=8             # 整份重写（~12min、$0.97）
node scripts/exp-json-patch.mjs --rescore=<results.json>                             # 不发请求，用当前判分逻辑重算
```

脚本会读 `~/.diy2/model.yaml` 里 `opencode-go` 对应 account 的 key（`--account=` 可换）；`--model= --arms= --forms= --cases= --out=` 可裁剪。期望答案由脚本内的 RFC 7396 / 6902 实现算出，并在启动时跑 RFC 标准向量自检。

## 附：YAML 的更新 / diff 格式有哪些

YAML 规范**没有**自己的 patch / diff 格式（没有 RFC 级的 YAML Patch）。现实里能用的是这四种：

| 方式 | 是什么 | 优点 | 坑 |
|---|---|---|---|
| 整份重写 | 模型输出更新后的整份 YAML | 无语法要学；可读 | 长文档重写保真度（见下节）；缩进敏感；注释 / 锚点 / 排版会被重排 |
| RFC 6902 / 7396 作用在 YAML 数据模型 | YAML 1.2 的数据模型 ⊇ JSON（映射 / 序列 / 标量），路径仍用 JSON Pointer；工具：`yq`、`yamlpatch`（Go，RFC 6902 on YAML）、Python `jsonpatch` + `ruamel.yaml` | 复用成熟规范与库；改动局部、输出短 | 注释、anchor/alias、tag、非字符串键无法经 JSON 模型无损表达；应用后重序列化会丢排版 |
| 文本 unified diff | `diff -u` / `git diff` + `git apply` / `patch` | 保留注释与排版；格式无关 | 语义弱（上下文行差一点就 apply 不上）；模型算行号 / 上下文容易错 |
| K8s Strategic Merge Patch | `kubectl patch --type=strategic`（YAML 原生：`null` 删键、列表按 `patchMergeKey` 合并…） | 对 K8s 清单很自然 | 只在 K8s schema 下成立，不是通用 YAML 标准 |

相近但不属于「diff 格式」：`yq` / `jq` 表达式（脚本）、YAML merge key `<<: *anchor`（复用，不是更新）、`ruamel.yaml` round-trip（工具，保留格式）。

## YAML vs JSON 对照（批 2 追加实验）

同一套 fixture / 用例 / 提示词 / 判分，只把待更新文档序列化成 YAML（`yaml.stringify` 2 空格块风格，25.9 KB，JSON 是 23.9 KB；prompt_tokens 10.5k vs 10.3k），要求模型输出 YAML，用 `yaml` 包解析后深比较。命令加 `--doc-format=yaml`。

### 语义探针（probe）

| 写法 | rfc-name | spec-brief |
|---|---|---|
| merge | 32/33 | 31/33 |
| jsonpatch | 33/33 | 33/33 |

和 JSON 版（31/33·33/33 / 33/33·33/33）基本一致；3 次失败全在 c5：YAML 里 `kb` 的键写成 `chat/: 4 个文件 · …`，模型把整段 `chat/: 4 个文件…` 当成了值（多抄了 `chat/: ` 前缀），JSON 版没有这个错。

### 整份重写（apply）

| 写法 | rfc-name（完全相等） | spec-brief（完全相等） | rfc-name（只看受影响子树） | spec-brief（只看受影响子树） |
|---|---|---|---|---|
| merge | 27/33 | 25/33 | 33/33 | 31/33 |
| jsonpatch | 27/33 | 25/33 | 33/33 | 29/33 |

- 总计：完全相等 **104/132（79%）**（JSON 107/132 = 81%）；只看受影响子树 **126/132（95.5%）**（JSON 119/132 = 90%）。
- 成本（132 次均值）：completion **15.1k vs 12.0k**（+25%）、reasoning **5.1k vs 2.4k**（2.1×）、每轮 **57s vs 42s**、总花费 **$1.21 vs $0.97**。
- 失败集中在 c6（删带 `/` 的键 `kb/chat/`）：YAML 下 `chat/: …` 这一行被读错，spec-brief jsonpatch 0/3。
- **结论：换 YAML 没把成功率抬上去**（完全相等 79% vs 81% 打平，受影响子树略好 95.5% vs 90%），但吐得更多、更慢、更贵，还多一个新坑（带 `/` 的键）。「JSON 成功率不高」不是 JSON 的锅，是「模型重写 24KB 长文档」的锅 —— 解法是局部 patch + 只回受影响路径（probe 下两种格式 / 两种序列化都 ≈ 98%）。

## 文件

- `scripts/exp-json-patch.mjs` —— 实验脚本（用例、提示词、判分、汇总都在里面；`--doc-format=json|yaml`、`--mode=apply|probe`）
- `scripts/exp-json-patch.fixture.json` —— 真实 system 上下文快照（本轮 step 1 的 `system` 段解析出的 YAML→JSON）
