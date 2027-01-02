# @diy-agent/app-diy

diy 的新客户端：Vite + React 19 + `@diy-agent/entity-chat`（UI）+ `@diy-agent/entity-runtime`（运行时）。

## 开发（单端口）

```bash
./sha.sh lab          # 开发实例：一个端口，UI（vite + HMR）与 /api 同源
./sha.sh stop         # 停本 worktree 起的实例（--all = 本机全部）
./sha.sh list         # 本机实例表：pid / 端口 / 数据根 / 入口
./sha.sh port|home    # 本 launch 的端口 / 数据根（脚本用）
./sha.sh status       # 一眼看清
```

没有「两个进程 + 代理」了：`server/dev.ts` 把 vite 以 middleware 挂进 diy 自己的
HTTP server，**dev 与 prod 拓扑一致**（一个进程、一个地址、`/api` 同源、SSE 不穿代理）。
端口不再写死在任何脚本里，缺省 `0` = 内核分配，实际端口落在 `<数据根>/app.port` 并打印出来。

**端口有粘性**：监听成功就把端口写进 `<数据根>/app.port`（**退出不删**），之后每次启动（包括改
服务端代码触发的自动重启、Ctrl-C 再起）都还回同一个端口 —— 书签与已经开着的标签页不会失效。
只有那个端口被别人占了才会换一个（内核分配）并重写记录。

那个文件只记「**上次用过的端口**」，**不是存活证据**（进程崩了它不会变，端口也可能已被别人占住）。
「现在有没有人在跑」只能靠探活：`GET /api/info` 自报的 `home` + 注册表里的 `pid` ——
`./sha.sh port` 走的就是这条路，它不读 `app.port`。

改 `server/**` 或 `entity-runtime` 源码 → 自动重启（`sha.sh lab` 的看护循环）；
改 UI → HMR，不重启。

验证（不用开浏览器）：

```bash
PORT=$(./sha.sh port)                       # 本实例实际端口（探活拿的，不是读 app.port）
curl -s "http://127.0.0.1:$PORT/api/info"   # 身份：app / pid / port / home / env / launch
curl -s "http://127.0.0.1:$PORT/api/chats"  # 数据面
./sha.sh test                               # 单测（配置裁决 / 端口裁决 / 注册表解析）
./sha.sh check                              # 类型 + lint
```

旧的 `npm run dev` / `scripts/dev.sh` / `scripts/stop.sh` 已删除：全部入口收敛到 `./sha.sh`，
根目录 `./sha.sh lab --app diy` 起的就是同一条开发路径。

## 运行空间：数据根 / 端口 / 入口名

「入口名（launch）」只决定**运行空间**，不是构建目标（lab / staging / prod 跑同一份产物、同一份代码）：

| 命令                             | launch  | 数据根（本 worktree） | 环境        | 端口                                |
| -------------------------------- | ------- | --------------------- | ----------- | ----------------------------------- |
| `./sha.sh dev` / `lab`           | lab     | `run/diy/lab`        | development | 0（内核分配，落 `<home>/app.port`） |
| `./sha.sh staging [--build]`     | staging | `run/diy/staging`    | development | 0                                   |
| `./sha.sh start`（= `diy web --mode production --home ~/.diy`） | prod | `~/.diy` | production | 5192 |

产物目录**固定** `apps/diy/build/prod/{web,server,cli}`（一个包目录一份产物）：多份并存靠
worktree（每个 worktree 有自己的 `build/`），不靠 `<variant>/` 子目录。

参数面**只有 argv**（不读 `DIY_*` 环境变量：谁都能改、看不见、还会继承），裁决只有一处
（`pkgs.ts/app/diy-runtime/src/config.ts`），声明只有一处（`pkgs.ts/app/diy-runtime/src/options.ts`，zod + `.cliOption()`，与 CLI
同一个解析器 —— 服务端入口 / dev 入口 / 每个 CLI 命令读的是同一份形状）：

```
数据根   --home          **必传**（核心没有缺省；生产 ~/.diy 由入口显式传，dev 入口传 run/diy/<launch>）
端口     --port / -p     > <home>/app.port 记录（仅非生产） > 缺省
         （生产 5192，其余 0；生产不拿记录当监听端口，只拿它当**探活候选**）
环境     --mode          **服务端入口 / `diy web` 必传**（production / development / test；dev 入口缺省 development）
入口名   --launch        （缺省由环境推：prod / lab / test）
其它     --name / --tools / --resume / --compact-keep / --compact-chars / --web-dir
模型      <home>/model.yaml（**只有这一份**：不读 --model-config、不回落 ~/.diy/model.yaml）
注册表   DIY_INSTANCE_REGISTRY / DIY_DEV_HOME（目录位置，不是运行配置；测试隔离用）
```

两条硬规则：

- **端口不承载身份，也不证明存活**：`app.port` 只是「上次用的端口」，判据是 `GET /api/info`
  自报的 `home`（+ 注册表 `pid`）。
  所以 `diy web` 第二次敲会**复用**在跑的实例（`--restart` 才先停再起），不会 EADDRINUSE 崩，
  也不会连到别的数据根/别的 worktree 的实例上。
- **非生产拒绝生产数据根**：`--home ~/.diy` 在 dev 入口直接报错（`--allow-prod-home` 才放行）。
  非生产也**不吃**记录里的 5192 —— 那会把生产门牌占住。
- **没给 `--home` → 报错退出（生产入口也不例外；生产根由入口脚本显式传）**：不按 launch 推导（那条回落会把数据根放进产物树，`clean` 一跑就删库）。
- **不自动续跑（默认 `--resume off`）**（2026-12-16 用户裁：禁止自动启动会话）：启动后由恢复清单
  （界面标题栏提示卡）列出「上次重启断掉的」让人勾选恢复；显式 `--resume auto` 才自动，且只认
  `interruptedByChat(bootAt)`（不再拿 `pendingByChat()` 全量——那会把几天前就停掉的历史脏行也叫起来跑）。

实例在启动时**自报**到 `~/.diy/dev/apps/<pid>.json`（与 diy-app / workbench 同一张表，
口径来自 `@diy-agent/dev-paths`）：dev 启动器、remote 发现、`./sha.sh list` 都读它。
`stop` 按注册表停（不按端口 kill —— 那会误杀连着的浏览器与 SSE）。

## 全局命令 `diy`（一条命令起服务）

> 对外只认统一命令 **`diy`**（`@diy-agent/diy` 的 bin：`diy app` 走 Electron 薄壳，其余子命令转给本包的 CLI 命令树）。
> 本包不再声明 `bin`（2026-12-24）；`bin/cli.mjs` 只是仓内 dev 入口。

```bash
./sha.sh build prod                # → build/prod/{web,server,cli}（生产完整产物）
cd apps/diy && ./sha.sh build     # 同上（在包目录里的简写）
./sha.sh link                      # 根入口：build prod + npm link（装完即可用）

# `--home` 与 `--mode` 必传（核心没有生产缺省；生产 = --home ~/.diy --mode production）
diy web --home ~/.diy --mode production            # 起服务（前台，Ctrl-C 停）；已有同数据根实例 → 复用。别名 `diy start`
diy web --home ~/.diy --mode production --open     # 就绪后打开浏览器（缺省不开；macOS 有副屏优先落到副屏）
diy web --home ~/.diy --mode production -p 6000    # 换端口（0 = 内核分配）
diy web --home ~/.diy --mode production --restart  # 先停同数据根实例再起
diy web --home ~/.diy --mode production --after 20 # 20 秒后停旧起新（**已有实例时先返回**，不杀调用者）
diy web --home /tmp/x --mode development           # 换数据根（沙箱 / 调试）
diy web --home ~/.diy --mode production --detach   # 起在后台（脚本 / 启动器用）；输出落 <home>/log/stdout.log
diy list               # 本机所有 diy 实例（`-j` / `--json` = 单行 JSON）
diy stop --home ~/.diy # 停本数据根（或 --all；--worktree <dir> 只停那个 worktree）
diy port --home ~/.diy | diy home --home ~/.diy   # 脚本用：打印端口 / 数据根（裸值）
diy --help             # 命令树。裸 `diy` 同上 —— **不会**起服务（没有隐式子命令）
```

**全部命令**（含 `web` 的进程生命周期）都在 `build/prod/cli/index.mjs` 里：命令树 / help /
`--json` / 退出码由 `@diy-agent/rpc/cli` 从 zod 声明生成，本地命令走 **mem 传输**（进程内，
不起服务、不开端口）。`bin/cli.mjs`（仓内 dev 入口）只做三件事：找到 CLI 产物、清掉继承来的 `DIY_*`、把 argv
原样交过去 —— 它自己不解析一个参数。

### 通用 MCP 客户端：`<home>/mcp.json`

数据根下可选放一份 `mcp.json`（Claude Desktop 的 `mcpServers` 格式）。启动时读取一次，
对配置里的每个本地 MCP server（stdio）用 `@ai-sdk/mcp` 连接并拉取它的工具，合并进 diy agent 的 ToolSet；
**没有这个文件 / 没有 `mcpServers` 时行为不变**（不连任何东西）。改配置后需重启实例生效。

配置字段（每个 server）：

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `mcpServers.<name>.command` | 是 | 启动 MCP server 的可执行文件 |
| `mcpServers.<name>.args` | 否 | 传给 command 的参数数组（缺省 `[]`） |
| `mcpServers.<name>.env` | 否 | 追加给子进程的环境变量对象（字符串 → 字符串；系统关键变量如 `PATH` / `HOME` 自动继承） |

示例（中性本地 echo server）：

```json
{
  "mcpServers": {
    "echo": {
      "command": "node",
      "args": ["./mcp-echo-server.mjs"],
      "env": { "EXAMPLE_TOKEN": "value" }
    }
  }
}
```

- **工具命名**：统一前缀 `mcp__<server>__<tool>`（如 `mcp__echo__echo`），避免与内置工具或不同 server 撞名。
  server / 工具名里的非 `[A-Za-z0-9_-]` 字符替换为 `_`；净化后重名或超过 64 字符时追加基于原始
  「server + tool」的稳定哈希后缀，因此同 server 内、跨 server、不同连接完成顺序下名字都稳定可预期。
- **失败行为**：某个 server 启动失败、连不上、初始化超时或 `tools/list` 报错，只记一条 `warn`
  （带 server 名）并跳过它；其它 server 的工具照常合并，启动、对话与内置工具都不受影响。
  配置条目字段非法同样只 warn 并跳过该条。
- **生命周期**：MCP 连接在后台建立（不阻塞启动），连接成功后下一轮对话即可用；实例关闭时逐个关闭客户端与子进程。

### 文档挂载：`diy docs`（2026-12-22 批 10，取代旧的 `diy facts`）

文档树 = 挂载目录（真源是目录里的 `.md`，不是新的数据模型）：上下文 `vars.docs` 里每个挂载根
一棵树（相对路径 → `{ size, desc }`，desc 只取 frontmatter）。默认只挂项目 `docs`；其余目录写进
`<项目目录>/.diy/mounts.yaml` 的 `mounts: [path...]`。

```bash
diy docs list              # 当前项目的挂载根（path / 目录 / 文档数 / 是否默认）
diy docs add .diy/knowledge # 加一个挂载目录（写 .diy/mounts.yaml）
diy docs remove .diy/knowledge # 删一个自定义挂载目录（默认 docs 删不掉）
```

查文档正文用 `fd` / `rg` / `read`（旧的 `diy facts brief|get|find|status` 已退役）。
`-j` 对所有命令都是「单行 JSON + `{ok,data}` 包装」。

### 日志：都落在 `<home>/log/`

不管前台还是 `--detach`，输出与日志都收在**数据根的 `log/`**（lab 实例 = 自己的
`run/diy/lab/log/`）—— 不要再 `nohup … >> /tmp/xxx.log 2>&1`：/tmp 会被清、多实例互相
覆盖（实测现场：prod 的输出曾散落在 /tmp/diy-prod-stdout.log）。

| 落点                                                                            | 谁写                                                              | 是什么                                                                                                             |
| ------------------------------------------------------------------------------- | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `log/app/YYYY-MM-DD.log`                                                        | 服务端 OTel 装配（`server/log.ts`）                               | **结构化主账**（jsonl；按天切 + 10MB×5 份 + 留 14 天）                                                             |
| `log/stdout.log`                                                                | `web --detach` 把子进程 fd1/fd2 接到这（`pkgs.ts/app/diy-cli/src/detach-log.ts`） | 人读终端行 ⊕ 裸 stderr（未捕获异常 / 第三方 console）；超 10MB 滚 `.1`                                             |
| `log/trace/YYYY-MM-DD.jsonl`                                                    | 服务端 trace 装配（`server/trace.ts` · `FileSpanExporter`）       | **调用链**（一行一个 span：trace_id / span_id / parent_id / name / duration_ms / attrs）；与 `log/app/` 同轮转口径 |
| `log/job/runs/<日期>/<id>/out.log`                                              | 后台作业                                                          | 每条 run 自己的输出（`jobs.tail` RPC 能读尾巴）                                                                    |
| `log/network/` · `log/error/` · `log/main.log` · `log/cli.log` · `log/crashes/` | **diy-app**（Electron 侧，共用数据根时）                          | 不是 diy server 写的；排查 Electron 侧才看                                                                        |

前台 `diy web` 的输出直接进终端（Ctrl-C 一起退），**不落** `stdout.log` —— 要留档用
`--detach`，或前台自己 `| tee`。日志写盘失败不带崩进程（旁路，只往 stderr 报一行）。

标准重启 / 观察姿势：

```bash
diy web --home ~/.diy --mode production --restart --detach   # 先停同数据根实例再后台起；输出落 <home>/log/stdout.log
# ⚠️ 生产根（~/.diy）的 `diy web` / `diy stop` 只给人手动敲；agent 工具里跑会被 CLI 拒
#   （#119：重启会掐掉页面的 WS、也把正在跑的轮 SIGTERM 掉）。lab / test 数据根不受限。
tail -f ~/.diy/log/stdout.log       # 看人读输出（启动期端口 / UI 路径 / ERROR 都在这）
grep '"level":"error"' ~/.diy/log/app/$(date +%F).log   # 结构化错误（机器 grep）
grep <trace_id> ~/.diy/log/trace/$(date +%F).jsonl        # 一条调用链（一轮对话的 span）
```

调用链**默认自包含**：span 直接落 `log/trace/`，不需要任何环境变量或外部 collector
（不需要真的起一个 OTLP 接收端）。标准 OTel 环境变量给了就再推一条 OTLP（本地文件照写；
具体外部服务由 dev 配）：

```bash
OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318 diy web --home ~/.diy --mode production --restart --detach  # 本地文件 + 标准 OTLP
DIY_TRACES=0 diy web --home ~/.diy --mode production                                                        # 全关（压测时用）
```

构建产物是三件：`build/prod/web/`（vite build 的 UI）、`build/prod/server/index.mjs`
（vite lib/ssr 打的服务端单文件）与 `build/prod/cli/index.mjs`（CLI 单文件），工作区包都打进去了。
全局命令只依赖这三件，不需要在运行时装 vite / tsx。发布时 `files` 只带 `bin/` + `build/prod/`。

一键试跑构建产物（不装全局）：`./sha.sh start`；沙箱验收：`./sha.sh staging`。

### 老机器上的旧命令残留

老的全局命令已退休（2026-12-24，统一 `diy`）。以前装过旧包的机器上可能还留着
悬空 / 过期的 `diy` 软链，`npm link` / `npm i -g` 会报 `EEXIST: file already exists` —— 删掉即可：

```bash
rm -f "$(npm prefix -g)/bin/diy"   # 退休的旧命令，删掉无副作用
```

### 发包

`files` 只带 `bin/` + `build/prod/`，`prepublishOnly` 会先 `./sha.sh build`；服务端产物已经把
工作区包和第三方依赖都内联了，所以装上就能跑，不需要额外装依赖。发布前记得去掉
`"private": true`（现在是防手滑）。

UI 表面只剩 **shadcn** 一份（裸 Tailwind + 自己的 `Markdown` / `BotAvatar`）。历史上的三面
（assistant-ui 2026-11-23 删、Astryx 2026-11-26 删）与删除理由见
`~/.diy/docs-archive/plans/2026-11-24-surface-parity.md` §7；多面注册表（`ChatSurface[]` /
`surfaceId`）已于 2026-12-21 删掉。

数据：`<数据根>/diy.db`（node:sqlite；生产数据根 `~/.diy`，lab 见上表）。落盘的东西：

- `chats`：容器元数据（项目/任务的名字、type、data、modelKey）——重启后原样回来
- `bot_roles`：**角色**（名字 / 颜色 / 人格 / 默认应答 / 模型 / 推理强度），一类房间共享一批
- `room_members`：成员关系的**镜像**（真源是角色表 + 房间 type，启动时按派生结果盖写；
  留着它只为了让「实体级覆盖」有个落点，本期不写）
- `entity_items`：消息 / 工具条目（展示用时间线）
- `room_entries`：房间公共日志（进各角色上下文的那份）
- `sessions/<chat>__<bot>.jsonl`：**会话唯一真源**（增量日志 + 轮末 checkpoint；文件不在库里）
- `deliveries`：每个 (message, 角色) 的投递状态（queued → delivering → delivered/failed）

老库里的 `bots`（每个容器一个同名 bot）由启动时的 `migrateBots` 折成角色，旧表改名 `bots_v0`
留档；会话文件也按 `from → to` 改名。旧的 `session_state.entries` / `sessions/*.json` 由
`migrateLegacySessionState` 一次性迁到 `.jsonl` 后删表。为什么这么折见
`~/.diy/docs-archive/plans/2026-11-24-bot-role.md`。

聊天走真实模型，模型数据**只来自本数据根**的 `<home>/model.yaml`（+ `<home>/providers.custom.yaml`

- `<home>/data/models.dev.json` 快照）。缺这份配置是一个**明确状态**：服务端照常起，界面上不出假模型，
  顶部挂横幅指向那份路径 —— 不会去别处找一份能用的（曾经的 `--model-config` 与「回落
  `~/.diy/model.yaml`」已删：那两条会让人在 `~/.diy/diy` 用自己的库、发别人的账号）。
  工具：`read` / `write` / `edit` / `bash`（`--tools files` 可关掉 bash）+ `ask` 提问卡。

多 bot（2026-11-30 起：**一个房间只有它自己的那个 bot**）：

- 没有 @：**房间自己的 bot 回复**（不再有「主 / 次」之分，`primary_flag` 已删）
- `@名字`：只让命中的 bot 回复
- `@all`：全体回复
- 输入框里打 `@` 会弹出本房间可 @ 的列表
- 成员是**派生的**：`bots` 表里 `domain_id` = 该房间的那一行（建房时自动创建，不可更换）；
  `bot_profiles` 只是**出生模板** —— 改模板影响新建的 bot，不影响已有实例
- 同一轮内多个 bot 并行；轮次之间串行；运行中也能插话（发送不变成停止，
  停止在顶部 ChatStatusBar，可按成员停）

接口：**命令面走 RPC**（`/rpc` 的 WebSocket；方法树 = `@diy-agent/protocol` 的 `diyApi`：
`info` / `chats` / `roles` / `chat` / `asks` / `drafts` / `journal` / `models` / `links`），
HTTP 只剩探活 `GET /api/info`（`app` + `home` 是判据）。没有 REST、也没有 SSE。

`roles` 就是「谁在这类房间里说话」：一类房间共享同一批角色，成员由
`membersOfType(roles, chat.type)` 派生 —— 所以**没有** `chats.addMember` 这个方法。

### 事件流：一条连接，多话题（##stream-mux）

> 这一节写于 SSE 时代（2026-11-22 迁到 RPC/WS：订阅是 `/rpc` 上的 `chat` 流，发送是
> `chat.send` 这类 unary 方法）。**纪律没变**：连接数 = 标签页数、房间是连接上的话题、
> 受理即返；下面出现的 `POST /api/...` 与 SSE 只是当时的具体载体。

**为什么要这样**：浏览器同源 HTTP/1.1 只有 6 条并发连接，且**按 profile 共用**。6 条常驻
SSE 占满后，同 profile 下对这个源的**所有**请求永久排队 —— 连 `/api/chats/:id/history`、
点「停止」的 POST 都发不出去（不是慢，是不返回）。

之前的接口是「一个房间一条常驻 SSE（`GET /api/chats/:id/events`）+ 每次发送再挂一条
`/chat` SSE 到整轮结束」，所以多页工作台里 **3 个聊天页**就能把 6 条吃满。现在的纪律：

- 连接数 = 打开的标签页数，**与开多少个房间无关**；
- 房间是连接上的话题（`chat:<chatId>`），订阅 / 退订走上面那两条 POST；
- 帧统一为 `data: {topic, event}`；`$conn` 是首帧，身份**由服务端给**（客户端自造 id 会和
  上一个进程 / 上一次连接撞车）；
- `POST /api/chats/:id/chat` **受理即返**（不再是一条挂到整轮结束的 SSE）。发送失败也走话题
  上的一条 `{kind:'error'}`，因为那时响应早就发完了；
- 一条话题只在**第一个**订阅者出现时接上房间广播，最后一个走了就摘掉 —— 没人看的房间不该
  还占着广播（老实现里它也占着一条连接）。

客户端侧：`chat-transport-rpc` 的 `StreamHub`（`src/hub.ts`），`watch()` = 订话题、
`post()` = 在已订话题上挂一份临时回调 + 一次 JSON POST。断线退避重连（0.5s→30s 封顶）
后按本地话题表重订，并对每个话题补一条 `{kind:'ready'}`，让上层补拉快照。

`GET /api/chats` 的每行除了 `Chat` 本身，还带两个**投影**字段（不属于领域类型 —— 它们
回答的是「侧栏这一行怎么显示」，写不回去）：

- `hasDraft`：有未发送的草稿（侧栏 ✎）
- `lastActivityAt`：该容器**最后一条 item** 的时刻（毫秒；一次 `GROUP BY` 查完，靠
  `entity_items(entity_id, at)` 覆盖索引，6409 条实测 0.7ms）。没聊过的容器**没有这个键**
  —— 侧栏显示「—」，不拿 `created_at` 冒充活动。改名字 / 改状态 / 加成员不产生 item，
  所以不算活动（要算就得给 `chats` 加 `last_item_at` 并在多个写点都盖章，目前不做）。

约束：

- `type: 'task'` 必须带有效的 `data.projectId`（侧栏按它分组，孤儿任务等于隐身）
- 服务端默认只用于本机实验：没有鉴权，且带 `bash`/`write` 工具
