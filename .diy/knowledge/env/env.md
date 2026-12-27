---
desc: 运行环境与开关（DIY_ENV 取值 / DIY_AUTO_SYNC / variant 分根）
updated: 2026-12-27
---

## env-values

production | development | test（无法识别的值一律按 production：宁可少开能力，不可误开）

（见 pkgs.ts/app/diy-runtime/src/runtime-env.ts）

## auto-sync

DIY_AUTO_SYNC=0：关掉 build/check/test/lab 入口的自动 sync，改为报错停下（默认会自动 sync 后继续）

（见 sha.sh / scripts/check-sync.mjs）

## variant

prod | test | lab | preview —— `lab`（开发实例，`./sha.sh lab --app diy`）· `preview`（编译后无 watch 的稳定实例，`./sha.sh preview`）· `test`（自动化测试隔离数据根）· 生产 `prod` = `~/.diy`。流程的 lab 步只用 `lab`；`preview` 仅作长会话稳定实例（原它的流程职责已并入 lab）。
