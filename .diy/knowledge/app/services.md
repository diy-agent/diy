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
- `dsn`（可选）：这个服务**自带的 DSN**（Bugsink 的 Sentry DSN）。服务 `running` 时 `/api/info` 的 `monitor` 字段就取它 —— 于是「dev 开、崩溃监控开」不需要任何人导出环境变量；显式 `DIY_SENTRY_DSN` 仍然优先。服务没跑就**不发** DSN（不假装能上报）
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
- **自愈**（实例在跑时每 5s 巡检一次，只看 `autoStart` 的服务）：进程不在了（且留档不是 `stopped` —— 也就是**不是人停的**）→ 退避重起（2s / 10s / 30s），连续崩到 3 次就**停手**，留一条 `failed`：「连续崩溃 N 次，已停止自愈」。人 `diy2 service stop` 之后**永远不会**被复活（判据就是留档 `stopped`）；端口被别人占着时也不重起（起了也起不来，只会刷屏）

## caveats

- **不起的两种情形**：`env === 'test'`（单测不去碰真机的端口与服务）、`DIY2_SERVICES=off`（临时关）
- 找不到 `lsof`（精简 PATH）时，占用者信息会缺 pid —— 只影响提示，不影响启停
- 自动拉起**不 await**：它慢不该把实例的可用时间往后推；进展看 boot 日志的 `外部服务 ... → running :<port>` 与 `<服务目录>/run/service.log`
- 登记里写相对路径没有意义（`cwd` 缺省 = 服务目录），数据请落在 `cwd` 下或 `~/.diy2/monitor/...`

## builtin

第一个受管服务是**崩溃收集**（Bugsink，Sentry 兼容，单进程 + SQLite）：

```
~/.diy2/services/bugsink/service.json     # 登记（autoStart / port 8765 / dsn）
~/.diy2/monitor/bugsink/venv              # 虚拟环境（pip install bugsink==2.7.3）
~/.diy2/monitor/bugsink/app               # bugsink_conf.py + db.sqlite3（数据就在这儿，别删）
~/.diy2/services/bugsink/run/service.log  # 它自己的日志
```

面板 http://127.0.0.1:8765/ （admin / `diy2-bugsink`），项目 `diy-app`。前端 RUM 与未捕获异常经
`@sentry/*` 报到这里（`apps/diy2/src/lib/monitor.ts`）；服务没起时前端不初始化。

**重建（换机器 / 数据丢了）**：

```bash
BASE=~/.diy2/monitor/bugsink
/Users/ccc/.local/share/mise/installs/python/latest/bin/python3 -m venv $BASE/venv
$BASE/venv/bin/pip install "bugsink==2.7.3"
mkdir -p $BASE/app && cd $BASE/app && $BASE/venv/bin/bugsink-create-conf --template=local > bugsink_conf.py
$BASE/venv/bin/bugsink-manage migrate        # DJANGO_SETTINGS_MODULE=bugsink_conf
$BASE/venv/bin/bugsink-manage createsuperuser
# 然后在 $BASE/app 里建项目（id=1），把 sentry_key 填进 ~/.diy2/services/bugsink/service.json 的 dsn
```

判定「上报是不是真的通」不要看页面有没有报错，看两处：`/api/info` 的 `monitor.dsn` 有没有值，
以及 `sqlite3 ~/.diy2/monitor/bugsink/app/db.sqlite3 "select count(*) from events_event;"` 有没有涨。
