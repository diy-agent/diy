# 实例三态：谁来跑、跑哪份数据、看谁的 UI

> 二次披露：`AGENTS.md` 与知识库只留一行结论，机制细节住这里。
> 代码真源：`pkgs.ts/app/diy-runtime/src/runtime-env.ts`（`DIY_ENV` 契约）· `apps/diy/sha.sh`（入口与数据根）· `diy --help` / `apiHelp()`。

## 一、一份产物，数据根显式给

**一份产物**：`./sha.sh build`（`build/prod`）；`DIY_VARIANT` 只是标签（dev 能力 / 种子缺省 / 实例显示名）。

**数据根只认显式值**：`DIY_HOME`（或 `--home`）。非生产没给 → **报错退出**（不推导、不回落）；生产缺省 `~/.diy`。路径由入口脚本按 `run/<app>/<label>` 算再传下去：`run/diy/lab`、`run/diy/staging`。

产物与数据分开 ⇒ `./sha.sh clean`（删 `build/`）不会删数据（数据在 `run/`）。

## 二、现行入口

| 入口 | 本质 | 用途 | 数据根 |
|---|---|---|---|
| `diy` CLI | **统一命令**（`diy app` 起 Electron 窗口 · `diy web` 起服务 · 运维子命令 list / stop / port / home / web / migrate-home / runs / usage / sessions / traces / ops / service） | 生产实例运维 / 看状态 / 知识库只读 | `--home` 必传（生产根 `~/.diy`）；`diy web` 的 `--mode` 也必传 |
| `run_code` 的 `api.*` | 功能面 RPC（`apiHelp()` 全量签名，唯一真源） | 与 diy 交互的**主面**（任务 / 聊天 / 批次 / 知识…） | 当前实例（`api.info()` 看） |
| `./sha.sh lab --app diy` | 开发实例启动器（HMR） | 人看 UI / agent 验证 | `run/diy/lab` |
| `./sha.sh preview` | 编译后无 watch 的稳定实例 | 长会话 / 不能被打断的验证（流程的 lab 步只用 `lab`） | `run/diy/<label>` 缺省 lab |
| `apps/diy/sha.sh staging` | 验收沙箱（`build/prod`） | 产物态验收 | `run/diy/staging` |

**命令名已统一 `diy`（2026-12-24）；diy1 旧客户端 `./diy.sh` 已删（#73，2026-12）** —— 以它们为口径的文档一律过期。

## 三、起停权限与数据根保护

- `test` / `lab` 由 agent 自由起停；**生产实例（`~/.diy`）不动**：不杀、不重启、不改数据根，重启留给用户。判据见 `.diy/knowledge/rule/dev.md` 的 instance-lifecycle 一节。
- 数据根只认显式值：别把 `~/.diy` 传给 lab，也不要把 lab 数据根当生产。

## 四、seed 与真配置

- **生产根永不种入**；`lab` 缺省自动只跑一次（`.seed-done`）。
- 真配置（`model.yaml` / `personas.yaml` / `providers.custom.yaml` / `data/models.dev.json`）由 `./sha.sh sync` 投影进 `run/<app>/<label>/`（源 = `~/.diy`，`DIY_SYNC_HOME=0` 关）。
- 只种示例数据：`./sha.sh seed`（示例房间）。
