# 业界 agent 对 JSON/文本做「变更识别」的格式调研

> 状态：草稿
>
> 2026-12-26 调研（批 3）。背景：前两批实验（`docs/plans/2026-12-26-json-patch-merge-exp.md`）里 RFC 6902 / 7396 的语义探针 ≈98%、但整份重写只有 ~80%；想要一种「模型完全听得懂」的 JSON 变更格式，先看业界怎么做。

## 一句话结论

**主流 agent 不把「结构化补丁协议」当给模型用的变更格式**，而是让模型输出**自然文本级的最小改动**（原文片段 → 新片段 / 统一 diff / 带 `// ... existing code ...` 占位的局部重写），由客户端工具做定位校验和报错：

- **锚点替换（old → new）是事实上最通用的做法**（Claude Code / Anthropic text editor、OpenCode `edit`、Zed `edit_file`、Aider `diff` 的 SEARCH/REPLACE 块）。
- **自由格式补丁**（统一 diff、`*** Begin Patch`）只在部分模型上开；工具链会**按模型适配格式**（aider 一个模型配一种最优 format；OpenCode 只给支持的 GPT 模型开 `patch`）。
- **JSON Patch / Merge Patch（RFC 6902 / 7396）**在业界的角色是**库/协议层**（yq、yamlpatch、k8s strategic merge patch），不是「让 LLM 写的格式」。我们自己的实验也印证：模型要算 JSON Pointer（`~1`/`~0`）与 null 语义，才是失真来源。

## 各家做法（附抓到的原文）

| 做法 | 谁在用 | 格式长什么样 | 定位靠什么 |
|---|---|---|---|
| 锚点替换 `old → new` | Anthropic text editor 工具 / Claude Code Edit（`old_string`→`new_string`）、**OpenCode `edit`**（`path`, `oldString`, `newString`，必须恰好匹配一次，`replaceAll` 才全换）、**Zed `edit_file`**、**Aider `diff`**（`<<<<<<< SEARCH` / `=======` / `>>>>>>> REPLACE` 块） | 给一小段原文 + 改后的内容 | **原文文本本身**（工具端做唯一匹配、多重匹配就报错） |
| 统一 diff / 补丁块 | **Aider `udiff`**（简化版 unified diff，`--- +++ @@ -/+`）；**OpenCode `patch`**（`patchText` 用 `*** Add File` / `*** Update File` / `*** Delete File` 段；与 OpenAI Codex CLI 的 `apply_patch` 同族）；Aider `diff-fenced`（Gemini 把路径放 fence 里） | 行级 `-`/`+` 上下文补丁 | 行号/上下文行 + 文件路径 |
| lazy edit + fast-apply 小模型 | **Morph Fast Apply**（模型只出「改动行 + `// ... existing code ...` 占位」，Fast Apply 模型合并，官方称 98% 准确率、亚秒）；Cursor fast apply 也是这一类 | 局部片段 + 占位注释 | 由 **apply 模型**把片段融回原文 |
| 路径协议 | **RFC 6902 JSON Patch** / **RFC 7396 JSON Merge Patch**（库层）；**yq / yamlpatch** 可作用在 YAML 数据模型；**K8s strategic merge patch** | `{"op":"replace","path":"/a/b","value":…}` / `{"a":{"b":…,"c":null}}` | JSON Pointer（`/` 分隔，`~0/~1` 转义，数组下标、`-`） |
| 整份重写 | **Aider `whole`**、OpenCode `write`、Zed `write_file` | 输出完整文件 | 不需要定位（代价见前两批实验：24KB 长文只有 ~80% 完全相等） |

验证过的来源：

- Aider 编辑格式（whole / diff / diff-fenced / udiff / editor-*）：https://aider.chat/docs/more/edit-formats.html
- OpenCode 工具（`edit`：`path`+`oldString`+`newString`，必须唯一匹配；`patch`：`*** Add File/Update File/Delete File`，只对支持的 GPT 模型开，其他模型给 `edit`/`write`）：https://opencode.ai/docs/tools/
- Zed 工具（`edit_file` 按文本替换、`write_file` 整份覆盖）：https://zed.dev/docs/ai/tools
- Morph Fast Apply（lazy edit + `// ... existing code ...` 占位）：https://docs.morphllm.com/quickstart

（Anthropic 官方文档在这台机器被地区限制挡住，没抓到原页；Claude Code 的 `Edit` 契约与 Anthropic text editor 工具的 `old_str/new_str` 同属锚点替换，上表按公开工具契约描述。）

## 从调研里能提炼的几条规律

1. **不要让模型算「定位」**：主流格式的定位物是**模型刚读完的原文片段**（照抄一段即可），而不是路径、索引、转义。JSON Pointer 的 `~0/~1` 和 null 语义恰是我们实验里仅有的语义失误点。
2. **输出越小越好**：所有主流方案都只让模型吐**改动部分**；整份重写只是兜底（`whole` 只在模型/场景合适时用）。
3. **工具端要校验 + 能报错**：唯一匹配（`edit` 的「必须恰好一处」）、行号对不上就拒（`git apply`），给模型重试的反馈。
4. **按模型适配格式**：aider 按模型选 format，OpenCode 只对支持的 GPT 模型开 `patch`；没有一种格式对全部模型最优。
5. **结构化数据（JSON/YAML）多数时候还是被当「文本」改**：要么 `str_replace` 命中的那段 JSON 片段（要求唯一），要么整份重写；真正的结构化补丁（JSON Patch/Merge Patch）留给程序与库，不进模型输出层。

## 对我们（JSON 上下文更新）的选型建议

如果目标是把「bot 的 vars / 系统上下文 JSON」的变更喂给模型或由模型产出，按「模型完全听得懂（≈100%）+ 输出短」排：

1. **首选：`path` 用「键名数组」+ 极简动作列表**（把 JSON Pointer 的转义直接消掉）
   ```json
   {"changes":[
     {"path":["vars","loop","mode"],"set":"loop"},
     {"path":["vars","kb","app/"],"set":"3 个文件 · …"},
     {"path":["vars","requirements","hint"],"delete":true}
   ]}
   ```
   - `path` 是字符串数组，`"app/"` 这种带 `/` 的键**不用转义**（这是我们实验里 c5/c6 的坑）；
   - 只有 `set` / `delete` 两个动作，没有 `op` 词表、没有 `~0/~1`；
   - 数组用数字下标（字符串 `"0"` 与键区分？用数字字面量或 `#0` 约定，实现时写清楚）。
2. **次选：锚点替换**（业界最通用）——`{"path":..., "find":"原文一小段", "replace":"新内容"}` 或 Aider/OpenCode 式 `oldString/newString`；好处是模型只要照抄，坏处是要保证唯一匹配、长文本里找起来费 token。
3. **不推荐把 RFC 6902 JSON Patch 或 Merge Patch 直接丢给模型写**：语义实验 98% 还行，但它有两个「不是模型语言」的坑（JSON Pointer 转义、null 语义），而且没有比 1 更省 token。
4. **整份重写只作兜底**；若非要用，别指望长文档完全相等（前两批：JSON 81% / YAML 79%），优先改成「只回变化部分」。

## 粗测：5 个难用例 × 5 种格式（2026-12-26 追加）

难用例 = 前两批里真翻过车的 5 条：c2（null 删键）、c5（`~1` 改键）、c6（`~1` 删键）、c9（null 语义）、c10（顶层删 help）。
模式：`--mode=probe`（只回答受影响路径/存在性，输出 ~200 token，不碰 24KB 重写），每条用例每种格式 5 次，格式说明统一放在 system（`spec-brief`）；compact JSON 给 merge/jsonpatch/pathset，pretty JSON 给 anchor/udiff。

| 格式 | c2 | c5 | c6 | c9 | c10 | 合计 |
|---|---|---|---|---|---|---|
| merge（7396） | 5 | 5 | 5 | 5 | 5 | **25/25** |
| jsonpatch（6902） | 5 | 5 | 5 | 5 | 4 | 24/25 |
| pathset（键数组 + set/delete） | 5 | 5 | 5 | 5 | 3 | 23/25 |
| anchor（find/replace） | 5 | 5 | 5 | 5 | 5 | **25/25** |
| udiff（统一 diff） | 5 | 5 | 5 | 5 | 5 | **25/25** |

- 125 次 122 对；3 次错全是同一个形状：c10 删顶层 `help` 后，模型把 `/vars/identity` 也答成不存在（又当成整份文档被换掉了）。
- **没有哪种格式明显胜出**（在给了格式说明的前提下）：文本 diff、锚点替换、键数组 pathset 都 100%。这再次说明「格式听不听得懂」不是瓶颈，「整份重写」的保真度才是。
- 花费：compact 45 次 $0.026 + pretty 50 次 $0.010 ≈ $0.04（加预跑共 ~$0.06）。
- 本轮只跑了「给模型补丁 → 模型回答」；没跑「模型写补丁 → 我们应用」（生成式），也没跑 apply（整份输出）。

## 落地（批 4）

`diy` 自己的 vars 增量已按建议 1 改成 pathset：`controlDeltaEnvelope` 产 `{"vars":[{"path":["task","body"],"set":"…"},{"path":["mounts","skill:demo"],"delete":true}]}`（`envelope.ts` / `wire-render.ts::deltaChangesOf`，旧的嵌套对象＋`path: null` 退役）；`WIRE_ENCODING` rev 2→3 / `delta: 'pathset'`（`WIRE_VERSION` 随之变，投影侧会要求 rebaseline）。help 里的格式说明、`docs/standards/context-tree.md`、相关单测同步更新。

