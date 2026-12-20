---
desc: 产物/数据分根用的变体（决定 build/<v> 与 run/<app>/<label>）
updated: 2026-12-20
---

## values

prod | test | lab | preview —— `lab`（开发实例，`./sha.sh lab --app diy2`）· `preview`（编译后无 watch 的稳定实例，`./sha.sh preview`）· `test`（自动化测试隔离数据根）· 生产 `prod` = `~/.diy2`。

