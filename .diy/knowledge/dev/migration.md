---
desc: 数据迁移（@diy-agent/migration）：版本表语义 / 加表规矩 / 旧库验证
updated: 2026-12-21
---

## system

迁移真源 = `@diy-agent/migration`（`pkgs.ts/core/migration`）：`schema_migrations` 版本表是「库版本」唯一真源。`applyMigrations`（src/run.ts）对**已记账**迁移 `continue` 跳过 `up()`；`probeMigration`（pkgs.ts/app/diy2-maintenance/src/migrate-mode.ts）也只按版本表判 pending（不靠 `done()` 体检）。⇒ **版本表说「N/N 迁完」≠ 库里表真齐。**

（见 pkgs.ts/core/migration/src/run.ts:1）

## create-schema-once

当前 schema 的整套 `CREATE TABLE IF NOT EXISTS` 只在 `createSchema()`（entity-runtime/src/db.ts），而它**只作为 `003-create-tables.up()` 跑一次**。`create-tables` 一旦记账，之后往 `createSchema` 加表/列**不会重跑** —— 老库永远缺新表。

（见 pkgs.ts/agent/entity-runtime/src/db.ts:721）

## add-resource

给 store 加表 / 列 = **新建独立迁移** `NNN-*.ts`（`pkgs.ts/core/migration/src/` + 注册进 `index-list.ts`）：

- 幂等：`CREATE TABLE IF NOT EXISTS ...` / `ADD COLUMN` 前查列；
- `done(rt)` 必须覆盖新资源（如 `rt.hasTable('x')`），否则老库基线认定「已完成」而不建；
- 改/加任何迁移文件后**重跑** `node scripts/gen-migration-checksums.mjs`（`check-migration-checksums` 护栏会拦不一致）；
- **禁止**只改 `createSchema`；**禁止**改已 applied 的旧迁移（不重放，只产生 checksum drift 告警）。

## checksum-scope

`checksums.generated.ts` 是**迁移文件**的指纹，不是库内容。`check-migration-checksums` 只拦「改了迁移文件没重生成」；对「往 `db.ts` 的 `createSchema` 加表」**完全无感** —— 别指望它兜底这类 bug。

## verify-old-db

`:memory:` / 新建库测试必然全绿（`003` 会完整跑 `createSchema`），会骗你。验证旧库行为：复制真实库到临时目录（**不是**直接对生产库 `openStore`）跑 `openStore(copy)`，或对真库 `readOnly` 探 `sqlite_master`；判据 = 迁移后新表在 + 读写不报 `no such table`。

## rehearsal-prod-copy

改/加任何迁移（或动 `entity-runtime/src/db.ts` 的 `createSchema`）后、**合入前**必须在 **prod 副本**上演练：

- `npx tsx scripts/verify-migration-prod.mts` —— 自动克隆 `~/.diy2/diy2.db` + `sessions/` 到临时目录（源库不动），在副本上跑完整迁移，成功且真跑了迁移 → 写戳 `node_modules/.cache/migration-rehearsal.json`；
- `./sha.sh check` 的 `check-migration-rehearsal` 护栏按戳判：本分支动了迁移面却没演练 / 演练后又改了文件 / 演练一条迁移都没跑到 → 红；
- prod 已跑过这条迁移（紧急修已上线迁移）时，用迁移前的备份副本：`--db ~/.diy2/migration/run/<批次>/diy2.db`（`executed` 必须 ≥ 1，对已迁到最新的库跑等于没测到）；
- 规范判据：`docs/standards/build-and-deps.md#migration-rehearsal`。

（见 scripts/verify-migration-prod.mts:1）

## incident-unique-constraint

2026-12-21：`135-project-id-uuid` 把 `work_artifacts.url` 里的 `/project/diy` 与 `/project/proj:diy` 都改写到同一个新 UUID，
撞了 `UNIQUE (chat_id, url)`，prod 启动迁移回滚到备份。合成单测全绿 —— fixture 里同一房只有一种旧写法，
真实库里同一房的两种写法同时存在。

教训：**改写到有 UNIQUE 约束的列必须先查重**（先到先得、后到者合并缺失字段再删行）；写完先拿 prod 副本演练。
现役 UNIQUE：`work_artifacts(chat_id,url)`、`bots(domain_type,domain_id)`、`work_requirements(task_id,number)`、
`task_units(task_id,number)`、`turns(entity_id,bot_id) WHERE ended_at IS NULL`、`task_batches(task_id) WHERE status='active'`。

（见 pkgs.ts/core/migration/src/135-project-id-uuid.ts:298）

## incident-turn-facts

2026-11-28：老库 `~/.diy2/diy2.db`（`schema_migrations` 19 条含 `create-tables`、无 `turn_facts`）启动即 `no such table: turn_facts`。根因 = `6c1944b8 feat(chat): 落盘每轮的结算事实` 把 `CREATE TABLE turn_facts` 加进 `createSchema` 却未配独立迁移。修 = 新增 `020-turn-facts` 迁移（幂等建表 + `done=hasTable`），真实库副本验证 `[migrate] 本次跑了 1 条：turn-facts`。PR #632。
