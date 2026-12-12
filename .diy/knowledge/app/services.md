---
desc: 受管外部服务（Bugsink 这类后台进程）怎么登记 / 起停 / 看状态（diy2 service）
updated: 2026-12-12
---

## when

**什么时候用它**：要给 diy2 挂一个「一直该在跑」的外部进程（崩溃收集 Bugsink、将来的 Langfuse / VictoriaMetrics 之类），或者有人问「这个东西是谁起的、端口被谁占着、为什么没起来」。

判据很简单：**它的寿命比实例长**（dev 关掉它还得收东西）→ 它就应该是受管服务，而不是 `nohup` 一下写进某人的 shell 历史。

## decl

登记就是磁盘上一份 JSON，人能直接编辑（不需要任何「注册命令」）：

`~/.diy2/services/<name>/service.json`

```json
{
    "desc": "崩溃收集（Sentry 兼容）",
    "command": "${DIY2_SERVICE_DIR}/venv/bin/python",
    "args": ["-m", "bugsink", "--port", "8765"],
    "cwd": "${DIY2_SERVICE_DIR}",
    "port": 8765,
    "path": "/",
    "autoStart": true,
    "stopWithApp": false,
    "env": {"DJANGO_SETTINGS_MODULE": "bugsink.settings"},
    "startTimeoutMs": 30000
}
```

- `command` / `args` / `cwd` / `env` 里可用占位：`${DIY2_DEVICE_HOME}`（= `~/.diy2`）、`${DIY2_SERVICE_DIR}`（= 这个服务的目录）、`${DIY2_SERVICE_NAME}`
- `port`：null = 不占端口（只能靠 pid 判活）；`path`：HTTP 健康路径，`2xx/3xx` 算健康；空串 = 只看 TCP 通不通
- `autoStart` 缺省 **true**（dev / lab / 生产起来就拉），`stopWithApp` 缺省 **false**（守护进程不随实例死）
- 缺 `command` 的登记当**不存在**（不是「用缺省命令」），`diy2 service list` 里不会出现

## cli

```
diy2 service list                 # 全部服务 + 状态（stopped / starting / running / failed / blocked）
diy2 service status <name>        # 含 pid / 端口 / 上次退出的原因 / 日志路径
diy2 service start <name> [--wait ms]
diy2 service stop  <name> [--force]
diy2 service restart <name>
diy2 service logs <name> [--lines 40]
```

`--home <dir>` 换设备根（缺省 `~/.diy2`）。日志在 `<服务目录>/run/service.log`（子进程的 stdout/stderr 直接落这里，不经应用转发）。

## lifecycle

- **状态是现算的**（不存真源）：pid 活着 **且** 端口在听 = `running`；进程活着端口没起 = `starting`；进程没了但留档说失败 = `failed`；端口被别的进程占着 = `blocked`（带占用者 pid / 命令名）
- **认领（adopt）**：端口已经在听、健康路径对得上 → 认为「别的实例已经拉过了」，不再起第二个（dev 重启循环、多实例并存都靠这条）
- **端口被别人占着**：健康路径不通 ⇒ `blocked`，**不抢占**；`stop` 也拒绝，除非 `--force`
- 启动失败（秒退 / 起不来）→ `failed`，`message` 里带 exit 码与日志最后一行；**留档在 `<服务目录>/run/state.json`**，进程没了以后再查仍知道为什么
- 起服务是 detached 独立进程组：停的时候整组收（`SIGTERM` → 等 → `SIGKILL`），然后再等端口真的放开才报 `stopped`

## caveats

- **不起的两种情形**：`env === 'test'`（单测不去碰真机的端口与服务）、`DIY2_SERVICES=off`（临时关）
- 找不到 `lsof`（精简 PATH）时，占用者信息会缺 pid —— 只影响提示，不影响启停
- 自动拉起**不 await**：它慢不该把实例的可用时间往后推；进展看 boot 日志的 `外部服务 ... → running :<port>` 与 `<服务目录>/run/service.log`
- 登记里写相对路径没有意义（`cwd` 缺省 = 服务目录），数据请落在 `cwd` 下或 `~/.diy2/monitor/...`
