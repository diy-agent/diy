# 草稿持久化设计（输入框 / 表单）

> 真源在服务端（SQLite `chat_drafts` 表 + RPC `drafts.list / put / remove`）；
> 客户端 `DraftStore`（`pkgs.ts/ui/entity-chat/src/drafts.ts`）只做内存镜像 + 写回。
> 2026-12-26 方案 B：先修「刷新就丢」的 bug，再把表单级用法统一到 `useDraftForm`。

## 1. 总原则

- **服务端是真源**：多窗口 / 多标签看到同一份；侧栏 ✎（`chat.list.hasDraft`）与前端读同一份事实。
- **提交成功才清**：`clearIfMatches` / `clearIfValueMatches` 只清「还是我发出去那版」的草稿；
  发送前不删，失败保留并退避重试。
- **误关要保留**：点遮罩 / 按 Esc 关掉的对话 / 页面切换不清草稿；显式「取消 / 放弃 / 不改了」才清。
- **不是 inbox**：草稿在 `say()` 之前，发送动作才把它变成 InboxItem。
- **不做第二真源**：客户端只有两份东西 —— 内存镜像（可丢）、以及卸载瞬间的薄 localStorage 未确认写兜底（写回成功即清，见 §8）。

## 2. 数据模型

表 `chat_drafts`（`pkgs.ts/agent/entity-runtime/src/db.ts`）：

| 列 | 含义 |
|---|---|
| `owner_id` | 草稿作用域（见 §3） |
| `field` | 这个作用域下的哪根输入 / 哪个表单（见 §4） |
| `value` | 任意 JSON（空内容 = 删行）；单条上限 256KB |
| `updated_at` | 最近写入时间（TTL 清理用） |

主键 `(owner_id, field)`。一个 owner 下可以有多条草稿。

## 3. owner 三级约定

| 级别 | 形态 | 用在哪 | 清理 |
|---|---|---|---|
| 房间 | `<chatId>`（任务 / 项目 / 全局房间 / 页面助手的合成 chatId） | 发言框、提问卡、批次面板里的输入、就地改名 | 删房间连带清（`chatId` 自身 + `dlg:%:<chatId>`） |
| 对话框 | `dlg:<kind>:<chatId>`（`dialogOwner(kind, chatId)`） | 还没有实体 id 的弹窗（新建项目 / 新建任务） | 删所属房间连带清；没挂房间的（`dlg:create-project:global`）靠 7 天 TTL |
| 页面 | `page:<route>`（`pageOwner(route)`） | 设置页 / 页面级长表单（模型、流程、维护、压缩、文档挂载、迁移助手） | 靠「提交成功清」；不随房间删 |

`dlg:` / `page:` 都是保留前缀，不是实体 id，不会去请求某个不存在的房间。

## 4. field 命名

- `composer` —— 聊天发言框（文本 `{ text }`）
- `ask:<askId>` —— 提问卡半填（结构化 `AskDraft`，见 §5）
- `form:<formId>` —— 表单级草稿（`formField(formId)`），`useDraftForm` 的默认形态
- 少数历史残留：`desc`（旧对话框描述，已无调用者）等

## 5. 提问卡草稿（`ask:<askId>`）

`AskCard` 用 `useDraftValue(chatId, 'ask:<askId>')` 存整张卡的选择 / 每题目文本。
它跟发言框同一张表、同一套同步，但**不算侧栏 ✎**（`hasDraft` 跳过 `ask:` 前缀：那张卡本来就在时间线上摆着）。
30 分钟没结局的 ask 草稿由服务端清理（`pruneAskDrafts`），提问有了结局后由 bot 运行时删除（见 §12）。

## 6. 入口不变量（2026-12-26 「刷新页面输入就没了」的根因与防线）

### 6.1 事故复盘

1. 刷新 / 切房间 → `ComposerEditor` 重新挂载，`ChangePlugin` 在挂载 effect 里**无条件**把编辑器当前文字
   （空串）推给外层 → `draft.setText('')`。
2. `DraftStore.setValue` 没有任何等值 / 空值判断：空串照写 → 该字段被标 `dirty` → `touched`。
3. `load()` 收到服务端草稿时，看到该字段在 `dirty` 里 → 跳过（以为是「本地更新的版本」）。
4. 600ms 后 `flushOwner` 发现值是空内容 → 走 `remove` → **把服务端那份草稿删了**。
5. 结果：输入框空白、草稿没了、侧栏 ✎ 也灭。

### 6.2 两层防线

- **编辑器层（`composer-editor.tsx` 的 `ChangePlugin`）**：挂载时不推任何 `onChange`；同一段文字不重复报
  （`last` ref 去重）。草稿恢复走 `ValueSyncPlugin`：`value` 变化 → 程序化改值 → `OnChangePlugin` 触发。
- **Store 层（`DraftStore.setValue`）**：
  - 与当前镜像**等值**（`stableKey` 比较）→ no-op：不标脏、不写、不排 flush；
  - 当前**没有草稿**且新值**没有内容**（`hasDraftContent` 为假）→ no-op：不会把服务端草稿删掉。

两层都有测试钉住（`pkgs.ts/ui/agent-ui-shadcn/tests/composer-mount-sync.test.tsx`、
`pkgs.ts/ui/entity-chat/tests/drafts.test.ts`）。**任何把「程序化同步」写进草稿的新代码都不许绕过这两条。**

## 7. 写入 / 读取流程（`DraftStore`）

- `ensure(owner)`：首次用某 owner 时一次拉回它的全部草稿（`drafts.list`）。没配置 transport 时只存内存。
- `setValue` → 内存镜像 + `dirty` + `scheduleFlush`（600ms 防抖）→ `flushOwner` 逐字段 `put`/`remove`；
  写失败保留 `dirty` 并退避重试（1s / 2s / … 封顶 30s），状态 `statusOf = 'error'`。
- 墓碑 `clearedFields`：本地主动清空过的字段，在途 `load` 不得用服务端旧值灌回来。
- `clearIfMatches(owner, field, expected)` 文本比较要 trim（发送用的是 trim 后的正文）；
  `clearIfValueMatches` 用稳定序列化（键顺序无关）比较。
- `flush(owner?)`：切房间 / pagehide 时立即写；不再有假的 `keepalive` 参数（见 §8）。

## 8. 卸载瞬间的兜底（薄 localStorage）

WS RPC 没有 HTTP `keepalive`，刷新 / 关页那一瞬发出的写不保证到服务端。兜底只做一件事：
**未确认写的本地记录**（`DRAFT_PENDING_KEY = 'diy2:drafts:pending'`）。

- `setValue` / `clear` 时**同步**把 `{ op: 'put' | 'delete', value, at }` 写进 localStorage；
- `flushOwner` 写回成功后按同值比对清掉该记录（写入期间又改了 → 留着）；
- 下次启动 `new DraftStore()` 构造函数把记录合并回来：`put` 还原成镜像 + `dirty`，`delete` 还原成墓碑 + `dirty`，
  并安排一次 flush 补写；`ensure` 时 dirty 字段不被服务端旧值覆盖。
- 它**不是第二真源**：写成功即清、坏 JSON 忽略、隐私模式下写不进也不影响输入。

## 9. 表单级用法（`useDraftForm` / `useDraftFormSync`）

### 9.1 由草稿驱动的表单（`useDraftForm`）

```tsx
const form = useDraftForm(dialogOwner('create-task', project.id), 'create-task', { name: suggestedName });
// form.value（={...initial, ...draft}）/ form.update(patch) / form.clearIfMatches(sent) / form.clear()
```

- `value` = 草稿合并 `initial`（草稿没有的字段用 `initial` 兜底；表单字段增减不炸）。
- `update(patch)` 局部改；等值 / 空值写按 §6.2 是 no-op。
- 提交成功：`clearIfMatches(提交那版)`；显式取消：`clear()`；误关：不动。

### 9.2 已有局部 state / 表单库（`useDraftFormSync`）

```tsx
const drafts = useDraftFormSync(pageOwner('models'), `model:${providerId}`, DEFAULTS, values, (next) => form.reset(next));
```

- 草稿加载完（或确认没有）后**一次**把草稿灌回局部 state；挂载时的初始值不算用户编辑，不写草稿；
- 之后 state 变化就写进草稿；改回初始值（例如保存后 reset）= 清草稿而不是写一份空草稿；
- 调用方在提交成功时 `clearIfMatches(已提交值)`。

### 9.3 一个 owner 下多个实体（`useDraftValue` + `draftValueOf`）

工作流设置页这类「一个页面里编多条实体」的，用 `useDraftValue(owner, formField(id))` 按当前实体切换订阅；
切换实体时用 `draftValueOf(owner, field)` 读该实体的草稿决定恢复还是用服务端值。UI 改动处显式 `setValue` 写入，
保存成功 `clear()`。

## 10. 已接入的表单

| 位置 | owner | field | 备注 |
|---|---|---|---|
| 聊天发言框（房间 / 项目 / 全局 / 页面助手） | `<chatId>` | `composer` | 编辑器的 `value` 回灌不会标脏（§6） |
| 提问卡 | `<chatId>` | `ask:<askId>` | 不算 ✎；答完清 |
| 新建项目弹窗 | `dlg:create-project:global` | `form:create-project` | 提交清 / 取消清 / Esc 保留 |
| 新建任务弹窗 | `dlg:create-task:<projectId>` | `form:create-task` | 标题草稿优先于 `suggestedName` |
| 任务 / 项目就地改名 | `<chatId>` | `form:rename` | 只在编辑态挂 owner |
| 需求现场编辑 | `<chatId>` | `form:requirement:<reqId>` | 保存成功清；「不改了 / Esc」清 |
| 提修改要求 | `<chatId>` | `form:note:<batchId>` | 有草稿自动把输入框打开 |
| 打回原因 | `<chatId>` | `form:reject:<batchId>` | 提交成功清；「不改了」清 |
| 模型设置（改名 / 账号名 / 加模型 / 接口 / 自定义服务商） | `page:models` | `form:rename:…` / `form:account:…` / `form:model:…` / `form:spec:…` / `form:custom-provider` | **API key 不进草稿**（`chat_drafts` 是明文） |
| 工作流与规范 | `page:flows` | `form:flow:<id|new>` / `form:spec:<id>` / `form:spec-new` | 每个流程 / 规范一条 |
| 维护任务（周期 / 淘汰参数） | `page:maintenance` | `form:interval:<taskId>` / `form:param:<taskId>:<key>` | 失焦 / 回车提交成功才清 |
| 压缩设置 | `page:compact` | `form:compact` | 提交 / 恢复缺省成功清 |
| 文档挂载（加目录输入） | `page:docs:<projectId>` | `form:add-path` | 添加成功清 |
| 迁移屏助手输入框 | `page:migration-assistant` | `composer` | 走 `useDraft` |

**不接草稿的**：搜索框、开关、下拉选择、布局 / 主题 / 折叠状态（偏好走 `localStorage`）、
故障注入面板（dev only）、删除确认等无输入或不可恢复的对话框。

## 11. 侧栏 ✎ 与 status

- `hasDraft(owner)`：任何**非 `ask:`** 字段有内容 → 行上亮 ✎（由 `chat.list.hasDraft` 种子 + 本端输入共同维护）。
- `statusOf`: `idle / loading / saving / saved / error`；发言框 `status=error` 时界面提示「草稿未保存」。

## 12. 清理与生命周期

| 场景 | 谁清 |
|---|---|
| 删房间（项目 / 任务） | `db.removeChat` 清 `owner_id = chatId` 与其下 `dlg:%:<chatId>` |
| 对话框草稿 7 天没人用 | 启动时 `pruneDraftOwners('dlg:', now - 7d)` |
| 提问卡草稿（30 分钟 + 已有结局） | 服务端 `pruneAskDrafts`；提问有结局后 bot 运行时会删（`bot-runtime`） |
| 提交成功 | 前端 `clearIfMatches` / `clearIfValueMatches` / `clear` |
| 显式取消 / 放弃 | 前端 `clear()` |
| 页面级 `page:` 草稿 | 靠提交 / 取消清；不设 TTL（表单内容通常不大） |

## 13. 已知边界 / 不做的事

- `page:` owner 目前没有服务端 TTL（若以后堆积，再加按前缀的清理）。
- 不做 localStorage 第二真源、不做跨设备同步（服务端真源已经够）。
- 不做草稿管理界面（「很多条脏草稿」时的批量清理暂缓）。
- 密钥类输入**永不**进草稿。
