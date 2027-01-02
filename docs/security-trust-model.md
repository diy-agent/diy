# 安全信任模型（diy 本机单用户 + 本地 agent）

> 状态：定稿 · 2026-12-31 · 对应 WorkItem #274 u2 / u3（原 #225 u49 / u50）

## 一句话

**diy 是「本机单用户工具」：信任边界画在这台机器的登录用户，不画在模型或网页上。**

- 可信：登录用户本人、同用户的本机进程（CLI / 脚本 / diy 自己）、用户自己配置的模型与内容源。
- 不可信：浏览器里的任意网页（跨站请求 / DNS rebinding）、本机其他用户、模型输出本身、第三方内容包与来源数据。

模型以**当前用户权限**在本机执行工具；被提示词注入或被诱导时，它能做用户能做的任何事。这是设计前提，不是可以靠护栏消灭的缺陷 —— 护栏只挡「特定高危模式」（跨站、越权接口、自杀式杀进程、敏感文件被其他用户读）。

## 防线分层

| 层 | 挡什么 | 在哪 | 备注 |
|---|---|---|---|
| 本机 HTTP / WS | 浏览器跨站请求、DNS rebinding | `pkgs.ts/app/diy-runtime/src/local-guard.ts` | 只绑 `127.0.0.1`；Host 必须是本机 + 实际监听端口，有 Origin 必须同源；**不加 token**（保 `diy web` 浏览器直开与 CLI fetch） |
| 响应头 / CSP | 被嵌帧、base 注入、插件对象 | 同上 `LOCAL_CSP` | `frame-ancestors 'none'` / `base-uri 'none'` / `object-src 'none'`；`script-src` 带 `unsafe-inline`/`unsafe-eval`（dev 与 `page.eval` 需要） |
| Electron 壳（窗口） | 页面整页导航外站、弹新窗、要浏览器权限 | `pkgs.ts/app/app-shell/src/index.ts` · `pkgs.ts/app/diy/src/index.ts` | `contextIsolation: true` / `nodeIntegration: false` / **`webSecurity: true` 显式**；`will-navigate` 只放行同源（`navigationDecision`），外站 http(s) 交系统浏览器，`file:`/`javascript:`/`data:` 连浏览器都不交；`window.open` 一律 deny；**Session 权限请求/检查全拒** |
| Electron 壳（恢复窗） | 同上 | `pkgs.ts/app/diy/src/recovery.ts` | 同一套：显式 `webSecurity: true` + `hardenWebContents(win)`（data: 页，一切导航/弹窗都拦） |
| 敏感文件权限 | 本机其他用户读配置 / 改可执行内容 | `pkgs.ts/agent/catalog/src/atomic.ts` · `migrate.ts` · `pkgs.ts/app/diy/src/content-update.ts` | 模型配置（`config.yaml` 含 API key、`sources/*`）**一律 0600**（旧 0644 也收紧）；内容更新写入只留属主：文件 0600 / 可执行 0700 / 目录 0700、指针 `current.json` 0600 |
| 内容更新 | 篡改安装包、路径穿越、tar bomb | `pkgs.ts/app/diy/src/content-update.ts` | integrity 必填且只认 sha512/sha256（fail closed）；只收普通文件/目录，拒 symlink/hardlink/特殊类型/重复/超限；装失败不切指针，起不来回滚 |
| 附件存储 | 隐私附件 | `pkgs.ts/agent/attachment/src/store.ts` | 目录 0700、文件 0600 |
| 保命契约（文字） | 模型自己下自杀式 kill | `pkgs.ts/agent/tools/src/system-sections.ts::GUARD_SECTION` | 作为 system 的 `guard` 节每轮投递；**只是文字**，执行层拦截现状见下节 |

## 工具层的信任模型（明确说清楚）

- **`write` / `edit` 可越界写**：相对路径按 cwd 解析并 realpath，但**不限制落在 cwd 内**（`pkgs.ts/agent/tools/src/file-write.ts::resolveWritePath`，edit 共用同一实现）。当前用户可写的任何路径都能写 —— 包括 `~/.diy/model/config.yaml`、`~/.zshrc`、源码仓外的文件。
  - 注：`edit` 的工具描述里还写着「必须在项目目录内」，那是**过期文案**；真实行为与 `write` 一样不拦越界。
- **`read` 可越界读**：`path.resolve(cwd, path)` 之后直接读到行窗口（`pkgs.ts/agent/tools/src/build.ts`），绝对路径直接生效。
- **`bash` / `pwsh` 无沙箱、无护栏**：`runBash` 直接 spawn 本机 shell，以当前用户权限执行；每条命令**没有人工确认**。`makeShellTool` 留了 `beforeRun` 钩子位（`pkgs.ts/agent/tools/src/shell/tool.ts`），但宿主装配（`pkgs.ts/agent/chat-tools/src/index.ts::buildChatTools`）**没传**这个钩子 —— 即当前执行层**没有任何命令拦截**。
- **`run_code`**：在 diy server 进程里执行 JS（同进程权限），不受 Electron 壳限制。
- **RPC**：同用户进程（CLI / Node fetch）带任意合法 Host 即可调用（无 token）；浏览器来源靠 Host/Origin 白名单挡。见 `local-guard.ts` 头注的取舍。

**推论**：安全边界 = 登录用户的 OS 账户权限。任何进入模型上下文的外部内容（网页、附件、工具输出）都可能诱导模型执行任意命令 —— 要降低爆炸半径只能靠「不把不可信内容直接接上高权限工具」「操作前人确认（Work 审批挡）」或操作系统级隔离（沙箱 / 独立账号），不是靠改几个前端参数。

## 自杀护栏评估（按 `DIY_HOME` 恢复）

### 现状（缺的是接线，不是判据）

- 判据纯函数已在：`pkgs.ts/agent/tools/src/shell/guard.ts::judgeSelfKill`（规则 1 显式 pid 命中自身/祖先、1b 按 `DIY_HOME` 判「谁是我家人」、2 Electron/diy 特征、3 候选词命中自身命令行、4 `pkill`/`killall` 无 pid 目标拦），配套 `collectSelfInfo` 与单测 `pkgs.ts/agent/tools/tests/before-run.test.ts`。
- 钩子位已在：`ShellToolHost.beforeRun`（`shell/tool.ts` 在 spawn 前调用，命中就 `[已拦截]` + 不执行）。
- 能力已在：读进程环境 `os.environmentsOf(pids)` 与 `os.hopSync(pid)`（`pkgs.ts/common/os/posix.ts` / `win32.ts`）都已实现。
- **没接线的只有宿主**：`buildChatTools` 调 `makeShellTool` 时没传 `beforeRun`；diy server 也没有任何 `judgeSelfKill` 调用点。guard 模块自 2026-10-02 起停用（头注写明了停用原因与两类已知误拦）。

### 结论

**能按 `DIY_HOME` 恢复，且建议恢复，但要分两阶段做（先只开低误伤规则，再修精度问题后全量开）。**
不建议「原样全开」：guard 头注记录的两类误伤会在真实开发里反复挡正常命令（例如用 heredoc 写含 `kill` 词的文档、收自己起的 Electron 测试实例）。

### 方案

阶段 1（低误伤，可立即做）：
1. 宿主接 `beforeRun`（`buildChatTools` → 可选的 `guard` 回调；diy server 装配时注入）。
2. **只在命令含 `kill|pkill|killall` 词时才采样**（`KILL_WORD` 预判，普通命令零开销）；命中才调 `collectSelfInfo(home, os.hopSync)` 与 `os.environmentsOf` 取 `DIY_HOME`。
3. 只启用四条：规则 1（祖先链 pid）、1b（同 `DIY_HOME` 的兄弟进程）、4（`pkill`/`killall` 无 pid 目标）、以及收紧后的规则 2 —— **只有段落里没有显式 pid 目标时**才按 Electron/diy 特征拦。
4. 自建实例必须能收：实测「`kill <自建实例 pid>` 放行、`kill <生产 pid>` 拦、`pkill -f electron` 拦」。

阶段 2（精度修完再全量开）：
- 规则 3 候选词只从 kill 段抽（不再从整条命令串抽），并扩 `STOP` 词表 —— 消掉 `pid`/`pgid` 类误伤。
- 规则 2 去掉裸 `main/index.mjs` marker（它把任意 worktree 的 Electron 都算宿主）；判据统一走 `DIY_HOME`。
- `collectSelfInfo` 目前只采祖先链 4 跳、`pgid` 填的是 `process.pid`（不是真进程组）；需要真采直接子进程 / 进程组，再补对应的回归单测。
- 每阶段都带单测（`before-run.test.ts` 同口径），并同步 `GUARD_SECTION` 文案。

### 不恢复的风险与代价

- 不接线的代价：模型误执行 `pkill -9 -f electron` / `killall` 会杀生产实例 → 白屏、进程无日志（2026-09-12 实测复现过，见 guard.ts 背景）。
- 恢复的代价：误拦让模型换个做法（可接受）；每命令的采样成本由「只在 kill 命令上采样」控制。
- 兜底不止这一道：`apps/diy-runtime` 的 `isProdHome` 闸会拒 `diy web --restart` / `diy stop` 打生产根（`DIY_AGENT_HOSTED=1` 时）；但它挡不了裸 `kill`，所以护栏恢复仍有价值。

## 本次（u2）落地的变化

1. Electron：`will-navigate` 同源白名单（外链走系统浏览器）、Session 权限全拒、`webSecurity: true` 显式（默认窗口 / diy 主窗 / 恢复窗）；恢复窗同样套 `hardenWebContents`。
2. 敏感文件权限：模型配置写入一律 0600（原子写 + 迁移）；内容更新写入只留属主（文件 0600 / 可执行 0700 / 目录 0700 / 指针 0600）。
3. 环境变量 `DIY2_DB_SLOW_MS` 改名 `DIY_DB_SLOW_MS`（`apps/diy/server/app.ts`），与注释口径一致。

## 怎么查 / 怎么验

- 导航判据单测：`./sha.sh test pkg app-shell`（`navigationDecision` / `originOfUrl`）。
- 权限位单测：`pkgs.ts/agent/catalog/tests/write.test.ts`、`migrate.test.ts`；`pkgs.ts/app/diy/tests/content-update.test.ts`（均 POSIX 断言，Windows 自动跳过）。
- 自杀护栏现状：`rg -n "beforeRun|judgeSelfKill" pkgs.ts apps` —— 目前只在 tools 包与它的单测里出现（宿主没接）。
- 相关文件：`pkgs.ts/app/diy-runtime/src/local-guard.ts`、`pkgs.ts/app/app-shell/src/{index,shell}.ts`、`pkgs.ts/app/diy/src/{index,recovery,content-update}.ts`、`pkgs.ts/agent/catalog/src/{atomic,migrate}.ts`、`pkgs.ts/agent/tools/src/{file-write,file-read,system-sections,shell/guard,shell/tool}.ts`。
