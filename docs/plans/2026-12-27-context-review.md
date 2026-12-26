# context 核心代码 review（2026-12-27）

> 状态：**草稿**（在分支 `exp/json-patch-llm` 上，随 PR #1295）
> 基线：`main` @ `bda951bc1`（含 #1305 updates 通用 deep diff）
> 范围：`pkgs.ts/agent/context/src/**`（4635 行）+ `entity-runtime` / `agent` 对它的消费点 + `apps/diy2` 的 UI 操作入口

## 0. 一句话结论

方向上 #1305 已经对了（单位分组 + 键数组 path + set/delete/udiff 行数组 + system 段内冻结）；
但**需求四条里两条只做到一半、一条没接线**，且包内还留着一条 YAML 时代的并行旧路（约占 1/4）。
真正值得动手的 5 件：去掉 `vars` 包装层 / 把 `help` 与 change signal 接上生产 / 删旧路 / 换 diff 生成器 / 补 udiff 边界测试。

## 1. 需求逐条判定

| 需求（用户原话要点） | 判定 | 证据 |
|---|---|---|
| ① context 本质就是一棵结构化树，**无所谓 vars** | ❌ 未满足 | system 仍是 `{context,tools,conventions,help,vars:{…}}` 一层包装：`envelope.ts:588` `emitJsonTraced({ ...extra, help: helpDoc, vars })`、`agent.ts:344-347`（合并静态段与信封）。`vars` 这个词还渗透在 `CONTROL_TOP_KEYS`、`hasTopLevelVars`、`VarsSchema` 与一半注释里 |
| ② 由多 provider 提供；**每个 provider 的 help 与字段本体都可变** | ⚠️ 一半 | 字段值每步现算 ✓（`assembleFromProviders`）；help 已变量化走 `updates.help` ✓（`delivery.ts:595` sections 含 help、`updates.test.ts:189`）；**但 help 在 session 创建时锁死**：`session.ts:176` `const helps = resolveHelps(...)` 只跑一次、`delivery.ts:225` `helpPlaces` 也是启动时定的 → 会话生命周期内 provider 的 help 改了永远进不来 |
| ③ 任何变化走 diff message，不重写 system；只有失控（tools 等）才压缩 | ⚠️ 大体满足 | system 段内冻结 ✓；`step()` 空 diff 返回空串不注入 ✓（`step-delta.ts:7`）；换段触发点 = compact / tools-changed / strategy-changed / static-changed / model-changed / WIRE_VERSION 变 / legacy 格式（`bot-runtime.ts:2657-2669, 2826-2882`）。遗留不一致：`staticSigOfBot`（`bot-runtime.ts:2675`）与 `staticSigOf`（`agent.ts:373`）只哈希 toolsHint，注释却写「工具说明 / 输出约定」——`conventions` 已变量化，注释过期 |
| ④ 变化源（含 UI 点验收 / 取消）**先通知 UI**，作为 context 变化来源一起投进 user message | ❌ 未接线 | 机制在但**零生产调用者**：`ChangeSignal`/`ctx.signal()`（`updates.ts:46`、`session.ts:152`）全仓只有测试调用；`sayEvent()`（`bot-runtime.ts:1229`）同样只有测试调用。UI 侧 `requirements.acceptBatch` / `close` / `remove`（`apps/diy2/server/app.ts:5771/5788/5806`）只改 store —— 不落房间事件、不发 notify、不 signal。现有 notify 来源只有 delegation（`app.ts:511`）、flow-loop（`app.ts:1737`）、compact、job-done、attachment |

推论：现在点一次「验收一批」，模型要到**下一步 diff** 才看到 `updates.batches` 的 `delete/set`，没有 causes、没有操作事件卡、没有 wake 语义。需求④ 要的是「事件先出现（UI 可见）→ 同时作为变化来源进 user message」。

## 2. 问题清单

### P1（会影响正确性 / 缓存 / 需求）

1. **`causes` 永远是空的**（需求④ 的另一半）。`updates.ts:230 causesFor` 只在 signal 命中时挂 causes；signal 无生产者 ⇒ `updates.<unit>.causes` 字段目前是摆设。`ChangeSignal.wake` 也没有任何消费者。
2. **`help` 冻结**（需求②）。见 §1 ②。要么每步现算 helps（并在 `helpSig` 之外用 diff 判变化），要么明确「help 变更 = 换段」并把判据写实（现在是「不换段，用 updates.help 送新值」）。
3. **udiff 文档承诺了没实现的东西**：`envelope.ts:64` 与 `UpdateChangeSchema.udiff` 的 describe（`envelope.ts:233-238`）写「也收含 `\n` 的单个字符串」，但 schema 是 `z.array(z.string())`、类型是 `string[]`（`updates.ts:29`），全包**没有任何归一函数**。`updates.test.ts:134` 的用例标题也写「解析兼收字符串」，测试体里没测字符串。
4. **数组按下标 diff**（`updates.ts:206-211`）：数组中段插入/删除会退化成「后缀整段重发」。`journal` 是 append-only 没关系，但 `batches` 的 `requirements` 这类数组若在中间改，会明显放大 updates。要么按稳定 id 当 map 送，要么用 `diffArrays` 求对齐。
5. **LCS 的代价与上限**：`diffLinesOf` 用 `Int32Array((n+1)*(m+1))`，1000×1000 = **4 MB/次**；`UDIFF_MAX_LINES=1000` 把「比 1000 行长的文档」全退回 `set` —— 恰好是最需要 udiff 的那类。另外 hunk 头（`unifiedDiffLines:148-153`）对每个 hunk 从头数 ops → 多 hunk 长文是 O(hunks×n)。
6. **每步都渲染全量**：`session.assemble()`（`session.ts:179`）每步都 `zod.parse` + `buildDelivery`（`subsetOf` + `helpDoc` 构造 + 全树 `emitJsonTraced`），而 `step()` 只用 `snapshot` 与 `units`、丢掉 `delivery`；`preview()` 再来一遍。CPU 与 token 无关，但房间多时明显（没测过）。

### P2（简化 / 一致性 / 可读性）

7. **死代码与旧路（约占 1/4 体积）**：
   - `projection.ts` 整份（`project`/`renderedHashes`/`diffUnits`/`DeltaDelivery`）—— 生产只剩 `envelopeText` 一处（`entity-runtime/src/history.ts`）在用；`delivery.ts:262 deliveryProjection` 0 调用；
   - `wire-render.ts`：`subsetOfDelta`（上一版 vars 增量遗物）、`emitYamlTraced`、`renderUnitsOf`、`leafPaths`；`toYaml` 只剩测试与 UI 侧；
   - `tree.ts:163 placeOf`、`changelog.ts:232 foldCtxLog`、`envelope.ts` 的 `appendUserKey` / `withNotify` / `chatEnvelope` / `tailEnvelope`（0 调用）；
   - `snapshot.ts` 整份（文件自述「当前无生产调用者」，只被 tests 与 `testing/wire.ts` 用）；
   - YAML 信封读侧（`isEnvelopeText` / `stripRuntimeSections` 的 YAML 分支）—— 老 transcript 还要读，建议明确标「只读兼容、禁新增调用」。
8. **两套变化判定**：`step-delta.ts:52-65 changedPathsOf`（按 units+places 深比较）与 `:80-81 diffDelivered`（按 deliveredValuesOf）各算一遍，理论上可能不一致；`paths` 直接取 `Object.keys(updates)` 就够了。
9. **注释互相打架**：`presentation.ts:15` 说「help 段变了也必须换段（helpSig 是复用判据）」，`session.ts:214-228` 已改成「help 不再参与判据」；`user-envelope.ts:10-12`、`envelope.ts:617`、`delivery.ts:140` 仍写「vars 增量 / YAML」。
10. **`open()` 的复用判据太绕**（`session.ts:220-239`：5 个条件 + `all-in-first-user` 特判），建议抽纯函数（本来 `snapshot.ts` 就是这个位置）并单测钉住。
11. **单测标题过期**：`session.test.ts` 里「重启恢复：同策略 + 同 help 指纹」「单元整体消失 → path: null」；`context-prefix-stability.test.ts:75` 描述还写「只有 vars 增量」。

## 3. diff：用不用专业库

现状：`updates.ts` 手写行级 LCS（`diffLinesOf` + `unifiedDiffLines`）+ 手写 hunk 头。纯函数、零依赖，符合 context 包「禁 `node:*`、会被 renderer 打包」的约束。

| 库 | 版本 / 体积(unpacked) | 能给什么 | 是否合适 |
|---|---|---|---|
| `diff`（jsdiff） | 10.0.1 / 822 KB（BSD-3，ESM，可按函数 tree-shake） | `diffLines`、`structuredPatch(…,{context:3})`（hunks 已是 ` ` / `-` / `+` 前缀行）、`applyPatch`、`diffArrays`；Myers O(ND) + `maxEditLength` 防病态输入 | **推荐**：直接替 `diffLinesOf` + hunk 头，输出形态不变（行数组），还能白拿 apply |
| `fast-diff` | 1.3.0 / 52 KB（Google diff-match-patch 精简） | 字符/词级、极快；没有行数组 API，要自己切行再拼 | 可选：用于「行内小改也想省 token」的后期优化，不建议现在换 |
| `fast-json-patch` | 3.2.1 / 161 KB | 生成/应用 RFC 6902 | **不建议**：我们已定「语义 deep diff（set/delete/udiff）」，RFC 6902 只是「能被读懂」，回到操作数组的路会重新引入噪音 |
| `microdiff` | 1.6.0 / 14 KB | 对象 diff（`[{type,path,value}]`） | **不建议**：它不管文本 udiff，我们仍得自己套一层；递归 diff 本身只有 30 行，不值一个依赖 |

建议：

1. 用 `diff` 的 `structuredPatch` 产出 hunk（把 `oldStart/oldLines/newStart/newLines` 拼成 `@@ -a,b +c,d @@` 头，保持现在的行数组形状）——wire 格式与 help 都不用改，`WIRE_VERSION` 也不变（同一份输出语义）。
2. 保留业务判据（只有 `jd.length < JSON.stringify(next).length` 才用 udiff，否则退回 `set`）——库不做这种经济性判断；同时把 `UDIFF_MAX_LINES` 从 1000 提到 ~5000（Myers 有时间上限，不再需要 DP 的 4 MB 矩阵）。
3. 加一个 `applyUdiff(text, udiff)`（自写 40 行或借 `applyPatch`）：现在只有「模型读」，但**回归测试**需要它做 round-trip 断言（见 §4），将来回放/校验也用得上。
4. 建议先做成「可替换的生成器」：`unifiedDiffLines` 留签名，内部换成库，一条 fixture 测试钉住输出（避免换库改掉模型已学会的形状）。

## 4. 测试补充清单

现有（context 包 9 个文件 1239 行 + entity-runtime 14 个相关文件）已覆盖：无变化空串、字段变化分组、append 下标、delete、单元整体消失、causes、udiff 基本形状、sections/help 变量化、preview 不偷推、system help 文本。

按昨天两组实验的结论，缺这些（每条说清放哪）：

**`pkgs.ts/agent/context/tests/updates.test.ts`**
1. udiff 上限边界：1000 / 1001 行；阈值 24 字符两侧；多 hunk（两处相隔 > 6 行）→ 两个 `@@` 头且行数正确；CRLF 与纯中文行；尾部换行差异（`"a\nb\n"` vs `"a\nb"` 不能把末尾空行吞掉）。
2. 「diff 不比整值短 → 退回 set」的分支（`updates.ts:167`）—— 现在无测试。
3. 三条互斥断言：一条 change 不会同时带 `set` / `delete` / `udiff`。
4. 字符串 udiff 归一：**若决定支持**，`udiff: "@@…\n-…\n+…"` 进 schema 后归一为数组；**若不支持**，断言 `ENVELOPE_ABOUT` 与 `UpdateChangeSchema` 的描述不含「也收…字符串」（把文档与实现钉在一起）。
5. 数组：中段插入/删除的形状（钉住现状或改 id map 后改断言）；空数组 ↔ 缺失。

**`pkgs.ts/agent/context/tests/session.test.ts` / 新 `roundtrip.test.ts`**
6. **round-trip**：对随机 fixture（中文长文 / 嵌套对象 / 数组）跑 `diffValues(prev,next)` → 用 `applyUdiff` + set/delete 回放到 `prev` 上 ⇒ 等于 `next`。这是把「udiff 可行」的实验结论变成不变量，最值钱的一条。
7. 失败不推进：`step()` 后不 `commit()` 再 `step()` ⇒ 同一份增量（现在只测了 preview）。
8. 真实文档 fixture：`docs/testing.md` 改 2 行 ⇒ udiff 的 token/字节 严格小于 `set`（防将来阈值/换库把收益弄没）。
9. `WIRE_VERSION` 变 ⇒ 重建段；help 变 ⇒ 不换段（已有）+「system 里仍旧 help、updates 里新 help」的一致性断言。

**`pkgs.ts/agent/entity-runtime/tests/context-updates.test.ts`**
10. 动态单元生命周期：mount 挂上 → 改值 → 卸载 → 同 id 重挂（应是一次 `set` 而不是 delete+set 两条）。
11. provider `help` 变化（等 §1② 实现后）：改 `provider.help` ⇒ 下一步 `updates.help` 出现那一条。
12. 工具失控：`toolsHash` 变 → 压缩换段（已有）；补 `WIRE_VERSION` 变与 `static-changed` 两种 pending 的换段断言。
13. UI 操作事件（等 §1④ 接线后）：`acceptBatch` / `close` ⇒ 房间出现一个操作事件 + 下一步 updates 带 `causes`。

**`pkgs.ts/agent/context/tests/`（清理）**
14. 过期标题改口径（`path: null` → `{path, delete:true}`；「同 help 指纹」→「同 wireVersion + 策略」）。

## 5. 简化（回「更简单」）

1. **去掉 `vars` 包装层**：system 顶层 = `{context, tools, conventions, help, identity, task, journal, …}`（provider key 直出）。代价：`WIRE_VERSION` 变 → 全库 session 一次 rebaseline；收益：模型的路径少一层、`vars` 相关代码与命名全消。
2. **删旧路**：`projection.ts`（把 `envelopeText` 挪到 `envelope.ts` 或 `wire-render.ts`）、YAML 写侧、`subsetOfDelta`、`snapshot.ts`、上面点名的 0 调用函数。读侧（老 transcript 的 YAML 解析）留一个明确标注的 `legacy` 模块。
3. **合并口径**：`paths = Object.keys(updates)`；unit 名单统一（`PLACE_CANDIDATES` 与 `chatRequirementsOf` 的 `MAP_SECTIONS` 现在是两份名单手工对齐，改成 provider 声明「我是 map 型」）。
4. **纯函数化**：`open()` 的复用判据搬进 `snapshot.ts`（并改名，它现在其实只判 system 快照）。

## 6. 未决（要用户拍板）

1. 去掉 `vars` 层吗？（会触发一次全库 rebaseline）
2. UI 操作事件（验收 / 取消 / 删需求）要不要接 signal+notify？（要接的话顺手把 `causes` 用起来）
3. context 包能不能加第三方依赖（`diff`）？还是坚持零依赖、自写 Myers？
4. `help` 是每步现算（真·可变）还是保持冻结（换段才更新）？
