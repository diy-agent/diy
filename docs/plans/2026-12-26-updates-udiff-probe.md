# 探针：context updates JSON 里「嵌套 udiff」可行吗（转义字符串 vs 行数组）

> 状态：草稿
>
> 2026-12-26 小轮探针（批 5，另一台 diy2 转达的问题）。脚本 `scripts/exp-updates-udiff.mjs`。

## 结论

- **可行。** 在给了格式说明的前提下，模型对 updates JSON 里嵌 `udiff` 的两种写法 **各 12/12 全对**（同样对照 `set` 整值 12/12）—— 读 diff 后正确算出「改动后那节还剩 4 条 bullet、第 2 条是新合并行」，也没被同一条 changes 里混着的 `set` 项带偏。
- **两种写法模型都同等好懂**；工程上**推荐行数组**（`"udiff": ["@@ …", " 上下文", "-旧", "+新"]`）：
  · 转义最少（不用在字符串里拼 `\n`，代码/JSON 文档里的引号与反斜杠不叠加转义）；
  · 每行一段，聊天预览/日志/UI 可按行渲染 diff，坏一行也看得见坏在哪；
  · 工具侧 `lines.join('\n')` 就还原（读的时候同时接受单个字符串，序列化只写数组，两种入口都行）；
  · 体积与字符串几乎一样（本次 10 行 diff：数组 JSON 710 字符 vs 字符串 699 字符）。
- 相比 `set` 整值：udiff 的 prompt 从 **5.2k token 降到 3.0k**（140 行文档改 2 行为 1 行的省法；文档越长省越多），准确率不降。

## 实验设置

| 项 | 值 |
|---|---|
| 模型 | `deepseek-v4.1-flash`（`fatfatjing@opencode-go`） |
| 材料 | `docs/testing.md`（141 行中文文档）；把「黄金 fixture」一节的两条 bullet 并成一条（净 −1 行），diff 1 个 hunk / 10 行 |
| updates 形状 | `{"docs":{"causes":[…],"changes":[{path, udiff 或 set}, {path:["docs","reviewStatus"],set:"已复核"}]}}`（照转达的例子；第二条 `set` 是「混着另一项」） |
| 三种写法 | `str`：`"udiff":"@@ -64,8 +64,7 @@\n …"`；`arr`：`"udiff":["@@ -64,8 +64,7 @@", " …", "-…", "+…"]`；`set`：`"set":<整份新文本>` |
| 提问（短答） | `bullets` = 更新后「黄金 fixture」节里 `- ` 开头的要点条数（期望 4）；`bullet2` = 该节第 2 条原文；`reviewStatus` = 那个 set 项的值 |
| 规格说明 | system 里给了 updates 形状说明（同 help 口吻：`set` 整值替换；`udiff` 行前缀/`@@` 头；两种序列化等价） |
| 次数 | 每写法 12 次 → 36 次请求；花费 $0.010 |

实际用的 udiff（截）：

```diff
@@ -64,8 +64,7 @@
 ## 黄金 fixture（LLM 回放）
 
 - 录制走 **provider 层**（`model.doStream()` 的原始 part），…
-- fixture 是**源码**，生成物一律 `fixtures/llm/gen/*.gen.ts`；`gen/` 进版本库，但别手改。
-- **录制只含模型输出，不含工具执行结果** —— …
+- fixture 是**源码**：生成物在 `fixtures/llm/gen/*.gen.ts`，**只录模型输出**（工具失败由测试自己抛）。
 - **错误场景必须来自真实数据**：…
 - 录制/查看：`node --experimental-strip-types tools/record-llm.mts list|record <名>|--dry`。
```

## 结果

| 写法 | 正确率 | 平均 completion token | 平均 reasoning token | 平均 prompt token | 平均耗时 |
|---|---|---|---|---|---|
| `str`（转义字符串） | **12/12** | 327 | 269 | 3031 | 3.7s |
| `arr`（行数组） | **12/12** | 376 | 318 | 3023 | 4.1s |
| `set`（整值对照） | **12/12** | 372 | 314 | **5249** | 3.3s |

（`str` 与 `arr` 的 token 差异在噪声量级；`set` 的 prompt 大 ~2.2k token，因为要重发整份新文本。）

## help / 格式说明建议

```
· updates = 上下文数据变化（不是新指令）：变化按单元分组（如 docs），每组 {causes, changes}。
  change 形如 {path:[键,…], …}，两种：
  · {path, set}    —— 该路径的值整体替换为 set 的值
  · {path, udiff}  —— 文本单元应用 unified diff 得到新文本；推荐行数组：
      ["@@ -旧起,行数 +新起,行数 @@", " 上下文行", "-删行", "+增行"]
    （也接受带 \\n 转义的单个字符串）。行前缀：空格=上下文、- =删、+ =增
```

（写给模型的一句「推荐行数组、也认字符串」即可；解析侧两种都收，产出一律行数组。）
