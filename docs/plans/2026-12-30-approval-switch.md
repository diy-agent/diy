# Work 审批开关分级：全局自动 + project bot 覆盖 + 自动验收接回（Work #276）

> 状态：草稿（Work #276 u1/u2/u3 实现方案）· 2026-12-30

## 0. 结论先行

| 需求 | 落法 |
| --- | --- |
| 1) 审批开关分级 | 生效顺序 **`work.approval_mode ?? projectBot.approval_mode ?? global ?? 'auto'`**。全局沿用 `<home>/flow/settings.json` 的 `approvalMode`（默认 `auto`）；project bot 新增 `agent_bots.approval_mode` 列（迁移 160，`NULL` = 跟随全局，`'auto' \| 'human'` = 覆盖）；RPC `projects.update({ approvalMode })` + 新设置页「审批」+ Work 工作流条同步 |
| 2) 上下文 vars 让 bot 知道 | `vars.works` 每条 `approvalMode` 改成**真正生效值**（含 project bot 层），schema 文案写清 `auto = 系统自动验收归档（不用等人） / human = 等人验收打回`；B 档提醒 / 账本口径文案按生效挡区分「自动挡会自动收」vs「人参与等人收」 |
| 3) auto 模式自动处理 | 新增轻量进程内 **AutoAccept**（`apps/diy/server/auto-accept.ts` + app 组合根接线）：事件驱动（账本 / 租约变化 + 关键 RPC 变更后去抖）+ 60s 兜底扫描；对生效挡为 `auto` 且满足现有验收条件的 Work 调同一份 `works.accept` 核心逻辑（actor = `system`），幂等 / 单飞 / 不递归。human 挡只等人 |

约束：不改 flow 功能、不重启/不依赖 flow-loop（flow-loop 若仍按旧配置开着则**与其互斥让位**，不双跑）；`work_works.approval_mode` 保留原语义；默认 `auto` 兼容。

## 1. 现状（main @ f230675da）

- `ApprovalMode = 'auto' | 'human'`，`DEFAULT_APPROVAL_MODE = 'auto'`，`effectiveApprovalMode(workMode, settings)` 只看 Work 覆写 + 全局（`pkgs.ts/agent/protocol/src/flows.ts`）。
- 全局 `<home>/flow/settings.json`（`FlowSettings { approvalMode }`），RPC `flows.settings / saveSettings`；UI 在设置 →「工作流与规范」→ 全局（`FlowTemplatesView`），Work 工作流条也读它（`pages.tsx` WorkflowBar）。
- per-Work `work_works.approval_mode`（null = 跟随全局）；`works.update({ approvalMode })` 写。
- 权限门 `assertAcceptActor`（`apps/diy/server/app.ts`）：human 挡只收 `actor.kind === 'human'`，auto 挡放行 bot / system。
- 自动验收原来由 flow-loop 的 `autoAccept` 做；2026-12-30 flow 模块暂停，prod `~/.diy/flow/flow-loop.json` 已 `readonly:true` + `scanIntervalMs:0` ⇒ **auto 挡也没人验收**，Work 全堆在人身上。
- `vars.works` 每条带 `approvalMode`（当前只按 Work 覆写 + 全局算），无 project bot 层。
- project bot = `agent_bots.type='project'`（`domain_id = projectId`，有 `root_dir`）；尚无审批列。

## 2. 关键决定与理由

### 2.1 全局总配置：沿用 `<home>/flow/settings.json` 的 `approvalMode`

它本来就只有一个键、语义就是「全局默认审批挡」、默认 `auto`，且 RPC `flows.settings/saveSettings` 与现有 UI 都在用。flow 模块暂停的是 flow 模板 / flow-loop / 流程推进，不是这个审批键；新建第二份全局设置会变成双真源（还得做迁移回填），违反「不动无关东西 / 保持兼容」。我们只读写这一个键，不再依赖 flow 其它能力。

### 2.2 project bot 开关：`agent_bots.approval_mode`（迁移 160）

- 语义同 `work_works.approval_mode`：`NULL` = 跟随全局；`'auto'` / `'human'` = 显式覆盖。
- 只对 `type='project'` 的 bot 写；RPC 校验取值。
- 读取：`listChats()` 的 project 投影带上（`ChatView.approvalMode`，省略 = 未覆盖 / 跟随全局），Store 新增 `projectApprovalModeOf(projectId)`（供生效解析 / 上下文 / 自动验收用）与 `setProjectApprovalMode(projectId, mode)`。

### 2.3 生效顺序（唯一函数）

`pkgs.ts/agent/protocol/src/flows.ts` 新增纯函数：

```ts
resolveApprovalMode({ work, projectBot, global }): ApprovalMode
// work ?? projectBot ?? global ?? DEFAULT_APPROVAL_MODE
```

`effectiveApprovalMode(workMode, settings)` 保持原签名（内部委托 `resolveApprovalMode`），避免破坏 flow-loop / 现有调用。服务端、上下文、UI 三处都用这一条。

## 3. 自动处理机制（u3）

### 3.1 谁、什么时机

**轻量系统机制（不靠模型轮次）**：`apps/diy/server/auto-accept.ts` 的调度器 + app.ts 组合根接线。

触发：
1. **事件驱动（主）**：
   - 账本 / 租约变更钩子 `onLedgerChange(workId)` / `onLeaseChange(workId)`（任何 `workitem_upsert` 工具、人点关闭/删除、租约 acquire/release/revoke/write 都会触发）；
   - 会改验收条件 / 生效挡的 RPC：`works.update`（改审批挡 / 重开）、`flows.advance|skip|assess|reject`、`projects.update`（切 project bot 挡）、`flows.saveSettings`（切全局挡）、`workItems.close|remove`。
   - 去抖 50ms 合并；同一 Work 排队一次。
2. **兜底扫描（辅）**：每 60s 扫一遍候选（SQL：open Work 且有 WorkItem 且无 open WorkItem），防漏事件 / 重启后补收；启动后（bootstrap 完）也扫一次。
3. **切换到 auto 时**：`flows.saveSettings` / `projects.update` 改成 auto 后立即触发一次扫描，已可验收的 Work 马上处理（不等人）。

### 3.2 判据与动作：走 `works.accept` 同一份核心

把 `works.accept` 的主体抽成 `acceptWorkCore(workId, actor)`（`assertAcceptActor` 仍在里面）：校验 work 存在 / 未归档 / 有 WorkItem / 无 open 条目 / flow 走完（`flowGateError`）/ 无在办委派（租约 active）→ 收 done 条 `closed` + journal + 房间公告 + Work `status=closed`。

- 自动验收调用 `acceptWorkCore(workId, { kind: 'system', id: 'auto-accept' })`；`assertAcceptActor` 在 `human` 挡会拒 `system`，在 `auto` 挡放行 ⇒ 权限口径与手动验收天然一致。
- **自动路径额外要求至少一条 `done`**（防「重开已归档 Work（条目全 closed）」被立刻再次归档；纯取消的 Work 也不自动归档）。
- 自动验收文案带「自动挡」前缀：journal `自动挡验收通过 Work「…」并归档（收口 N 条 WorkItem）`，房间公告 `announceWorkItemAction`（`sayEvent` 是 quiet，只留痕不叫醒 bot）。
- 不满足条件（`work/open-items` / `work/flow-incomplete` / `work/active-delegations` / `work/empty` / `agent/approval-human-required`）视为**正常跳过**（不打 warn）；其它异常记 warn。

### 3.3 幂等、防循环、并发

- **单飞**：每个 workId 一个 in-flight 集合；同 Work 同时在跑只跑一次；in-flight 期间新的 `schedule(workId)` 直接丢弃（验收成功已归档；失败等下一次变化再触发）。
- **幂等**：`acceptWorkCore` 对已关闭 Work 直接返回 `alreadyClosed`；调度器处理前先看 `work.status !== 'closed'`。
- **防递归**：验收会写 WorkItem（done→closed）→ 触发 `onLedgerChange` → 又会 `schedule(workId)`；因为①去抖到 50ms 后、②in-flight 丢弃、③处理前判 closed，最多一次空跑。宿主明确不在 `acceptWorkCore` 里再调 `schedule`。
- **防双机制并行**：过渡期互斥 —— 若 flow-loop 监督器仍按旧配置开着（`readonly=false && autoAccept=true`），新 AutoAccept 让位（不动作）；flow-loop 已停（prod `readonly:true`，本功能默认场景）则由新机制接管。不重启、不调用 flow-loop。
- **兼容默认**：默认全局 `auto` ⇒ 已存在的 Work（`approval_mode` 为 null）都按 auto 生效，行为从「没人收」恢复为「自动收」；显式 `human` 的 Work / project bot 仍只等人。

## 4. 修改清单

| 层 | 文件 | 改动 |
| --- | --- | --- |
| 契约 | `pkgs.ts/agent/protocol/src/flows.ts` | `resolveApprovalMode`；注释更新 |
| 契约 | `pkgs.ts/agent/protocol/src/api.ts` | `projects.update` 加 `approvalMode`；文案更新 |
| 契约 | `pkgs.ts/agent/protocol/src/types.ts` | `ChatView.approvalMode?` |
| 迁移 | `pkgs.ts/core/migration/src/160-agent-bot-approval-mode.ts` + `index-list.ts` + checksums | 加 `agent_bots.approval_mode TEXT` |
| 存储 | `pkgs.ts/agent/entity-runtime/src/db.ts` | `BotRow.approvalMode`、读列、`projectApprovalModeOf` / `setProjectApprovalMode`、`projectToChat` 投影 |
| 上下文 | `pkgs.ts/agent/work/src/workItems.ts`、`entity-runtime/src/bot-runtime.ts`、`globals-schema.ts`、`workItems-remind.ts` | `WorksContextSource.projectApprovalMode`；`vars.works.approvalMode` 用三层生效值；schema/提醒文案区分 auto / human |
| 服务端 | `apps/diy/server/app.ts` | `approvalModeOfWork`、`assertAcceptActor` 用三层；`acceptWorkCore` 抽出；`projects.update` 写/回显 project bot 挡；AutoAccept 接线；关键 RPC 触发 |
| 服务端 | `apps/diy/server/auto-accept.ts`（新） | 去抖调度器 + 单飞 + 兜底 timer（可单测） |
| 客户端 | `pkgs.ts/ui/chat-transport-rpc/src/index.ts` | `projects.update` 输入加 `approvalMode` |
| UI | `apps/diy/src/workbench/ApprovalView.tsx`（新）、`settings.ts`、`pages.tsx` | 设置页新「审批」段（全局默认 + 各 project bot 开关）；Work 工作流条按三层算生效挡 |

## 5. 测试与验收

- 纯函数：`resolveApprovalMode` 多层优先级；迁移 160（列存在 / 幂等）。
- 上下文：`worksContextValue` 生效值（project bot 覆盖 / 全局）；`envelopeHint` auto vs human 文案。
- RPC：`projects.update({approvalMode})` 落库与回显；生效挡三层；`assertAcceptActor`；AutoAccept 在 auto 挡自动验收归档（含 human 挡不自动收、project bot=human 覆盖全局 auto、切回 auto 后立即收）；防重复（同一 Work 只收一次 / 已关闭幂等）。
- 运行：`./sha.sh build-pkgs` + `./sha.sh check all` EXIT 0。

## 6. 风险 / 不做

- 不做 flow-loop 改造 / 不恢复 flow 功能；不改 `work_works.approval_mode` 列。
- 不自动打回（打回仍归人 / 由 bot 自己按流程重做）；自动验收只在条件完全满足时发生。
- 未设任何开关的旧库：全局 `auto`（无 flow/settings.json 时默认）→ 自动挡生效。
