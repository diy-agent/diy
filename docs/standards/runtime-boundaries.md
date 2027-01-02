# 运行时边界规范（runtime-boundaries）

> 主题：进程 / 平台 / 模块图 / 产物形态的边界。**总纲见 [`README.md`](./README.md)**。
> 这一组规范都在防同一类事故：某个东西在开发机上刚好能跑，换个环境（打包后、别人的机器、浏览器）就静默失效。

## sync-io：主进程与服务端不许有同步 IO

**判据**：`apps/diy-app/src/{main,shared,preload}`、`apps/diy/server` 里出现 `*Sync` 的磁盘 / 子进程调用
（`readFileSync`、`statSync`、`execSync`、`spawnSync` …）即违反。基线之外一律红。

**为什么**：主进程是单线程事件循环，一次 `statSync` 挡住的是整页 UI、所有 RPC、所有流式输出。但它不总是 bug ——
启动早期的读写、原子写工具本身、CLI 的一次性初始化都在「没有并发可挡」的窗口里。全仓机械改异步会造出比问题更大的风险，
所以用棘轮而不是一刀切。

- **不扫** renderer（不碰 fs）、CLI（一次性进程，没有并发可挡）、测试（同步读写反而更可读）。
- **逃生口**：`// sync-io-ok: <非空理由>`（本行或上一行）。理由空着不算数。
- **存量**：`LEGACY_SYNC_IO_BASELINE` 按文件钉数、**只许减**；改好一处就把数字调小。

**正例**：`await readFile(...)`；启动期确实要同步自报的，写清 `// sync-io-ok: 启动期同步自报「配置在不在」，只判存在不读内容`。
**反例**：在 RPC handler 里 `existsSync` / `readFileSync` / `execSync('git rev-parse …')`。

**怎么查**：`./sha.sh standards sync-io`（`--list` 只列、`--by-file` 刷新基线、`--self-test` 自检，均透传）。

## await-required：异步返回值必须 await，不许当同步值用

**判据**（三条，类型感知）：

- **as-cast**：把「可能返回 Promise」的联合类型（`X | Promise<X>`）用 `as` 断言成不含 Promise 的类型后同步使用。
  `as` 把 Promise 变没了，tsc / oxlint 都看不见。
- **sync-use**：对 Promise 类型的值做同步取值/操作 —— `.length` / `[i]` / 当函数调 / spread / for-of /
  模板插值（`.then` `.catch` `.finally` 不算）。
- **floating**：表达式语句的结果是 Promise，却既没 `await`、也没 `void` 显式丢弃、也没
  `.catch` / `.finally` / 带拒绝回调的 `.then` 处理 —— 拒绝会变成 unhandledRejection。

- **逃生口**：该行或上一行写 `// await-required-ok: <非空理由>`。
- **不扫** tests / 夹具（同步 fake 合法）、node_modules / 产物目录，以及**没有 tsconfig 的独立脚本**
  （`pkgs.ts/common/rpc/probes`、`pkgs.ts/common/rpc/examples` —— 不进构建链）。
- **扫描范围**：`pkgs.ts/**` / `apps/**` 下全部 `tsconfig*.json`（含只有 `tsconfig.build.json` 的包，如 `common/os`）覆盖到的源文件。

**为什么**：2026-12-25 真事故 —— `cost-analysis.ts` 里 `db.prepare('PRAGMA …').all() as Array<…>`：
`db` 是 `DbReader | AsyncDbReader`，取 `store.db` 时是异步端口（`.all()` 返回 Promise）→
`cols.some(...)` 在 Promise 上抛 TypeError → 被 `catch { return false }` 静默吞掉 →
`prefix_verdict` 这一列**从来没被 SELECT**，花费归因全部退回旧路径，一条正常的压缩换段被报成
「我们破坏缓存（bug）」。tsc 不报（`as` 骗过它）、oxlint 不报（不看类型），只有类型感知检查抓得住。
同批还查出 9 处浮空 Promise（失败路径少 `await`、async 回调未等），一并修了。

**正例**：`const cols = await db.prepare(…).all()`；明确不等 → `void doAsync()`；
要 `.then` 就当它带 `.catch` 或第二参。

**反例**：`db.prepare(…).all() as Array<…>`；`asyncFn();`（既不 await 也不 void）。

**怎么查**：`./sha.sh standards await-required`（`--list` 只列、`--self-test` 自检）。

## os-boundary：平台事实只许住在 `@diy-agent/os` 策略层

**判据**：`pkgs.ts/**` 与 `apps/**` 的源码（不含测试、依赖/产物目录）的**代码区**出现平台/运行环境事实读取即违反：
`process.platform` · `process.arch` · `process.versions.electron` · `os.platform()` · `os.arch()` · `os.type()` ·
`import { platform | arch | type } from 'node:os'`。注释与字符串内容不参与匹配（历史说明是合法引用；模板 `${}` 里的代码仍算）。

**豁免**：`pkgs.ts/common/os/`（策略层；唯一读 `process.platform` 的是 `os-instance.ts`）· 测试（`tests/` /
`__tests__/` / `*.test.*` / `*.spec.*`）· `scripts/` 构建工具（不在扫描范围）。
浏览器端的 `navigator.platform` 不算：renderer 没有 OS 策略层，属浏览器特性检测。

**为什么**：平台判断散在多处时，「Windows 上为什么不对」要读十个文件才知道从哪分叉，
而且每个判断都是一个要单独测的平台分支。住进 `@diy-agent/os` 策略层之后，其余代码按能力位/
策略 API 降级（`os.caps.*` · `os.resolveShells()` · `os.openUrlCommand()` …），跨平台行为只有一处可推导。
（2026-12-14 旧版随 diy-app 删除而退役；2026-12-27 以全仓 `pkgs.ts`/`apps` 为扫描对象重启。）

**正例**：`import { os } from '@diy-agent/os'` 之后按 `os.caps.keepRunningOnWindowClose` /
`os.caps.sips` / `os.caps.launchd` / `os.caps.windowPlacement` 等能力位分支；平台命令由策略给
（`os.openUrlCommand(target)` / `os.openDirCommand(dir)`）；子进程环境走 `nodeChildEnv(env)`
（Electron 里 fork 的 Node 子进程要带 `ELECTRON_RUN_AS_NODE=1`）。
**反例**：业务代码里 `process.platform === 'darwin' ? 'open' : 'x'`；`import { platform } from 'node:os'`；
`process.versions.electron ? { ...env, ELECTRON_RUN_AS_NODE: '1' } : env`。
**逃生口**：`// os-boundary-ok: <非空理由>`（本行或上一行）。

**怎么查**：`./sha.sh standards os-boundary`（`--list` 只列、`--self-test` 自检）。

## renderer-boundary：renderer 的 import 图里不许有 node / electron

**判据**：从各 renderer 入口递归解析 `import` / `export … from`，命中 `node:*`、node 内置模块名、`electron` 即违反。
`import type` / `export type` 跳过（编译期擦除，不进运行时）。

**为什么**：2026-11-04 真事故 —— `index-*.js` 抛 `ReferenceError: process is not defined`，窗口纯黑。
链是 `export * from "@diy-agent/jobs"` → 包的 barrel 带出 `node:child_process` → 后者**模块顶层**读 `process.platform`。
`tsc` 只看类型、`oxlint` 不看跨包图、文本正则只看到一行干净的 `export *` —— 只有一个能真遍历 import 图的东西抓得住。

**正例**：renderer 只用 `@diy-agent/*` 里明确 browser-safe 的入口；barrel 只 re-export 浏览器可用的东西。
**反例**：renderer 里 `export * from` 一个内部包，而那个包顺带引了 `node:fs`。

**怎么查**：`./sha.sh standards renderer-boundary`。与 build 阶段 vite 的 `browserSafe` 插件是两层：
脚本给来源链、能拦在 PR；插件兜动态 resolve。

## no-repo-script：发布产物不许依赖仓内脚本

**判据**：任何**用户可见**的路径 —— UI 文案、启动日志、agent 报错、初始化流程 —— 不得要求用户「在仓库根
跑 `./scripts/…`」，也不得把「让 app 能跑」的唯一出路交给仓内脚本。开发期便利（`sha.sh sync` / `dev` 里调种子脚本）
不算违反，但**不能进入任何用户可见文案**。

**为什么**：发布的 app 里没有 `scripts/` 目录。2026-12-01 真事故：模型配置缺失时横幅让人「仓根跑
`./scripts/seed-run-home.sh`」—— 对安装版是死路，用户看到这句话就无解。正确形状是出口在应用内
（设置页写 `model.yaml`、拉目录快照）。

**正例**：`在应用「设置 → 模型」里填 provider 与 key（会写到 <home>/model.yaml）`。
**反例**：`填充：./scripts/seed-run-home.sh <数据根>`；`缺配置时请在仓库根执行 ./scripts/xxx.sh`。

**怎么查**（review 动作，两条都要过）：

```bash
# ① 运行时会给用户看的字符串里，不该出现仓内脚本路径
rg -n '\./scripts/|scripts/[a-z-]+\.sh' --glob '!node_modules' --glob '!*.md' --glob '!scripts/**' --glob '!**/sha.sh'
# ② 新出现的「让 app 能跑」路径有没有 app 内等价动作（设置页 / RPC / 内置资源）
```

允许的形态：`scripts/` 里的脚本被 `sha.sh`（开发期入口）调用；注释里指路给开发者。
不允许的形态：错误文案、UI 提示、打包产物里的任何代码路径指向仓内脚本。

## no-emit：源码目录旁不许有编译产物

**判据**：`pkgs.ts/*/{src,tests,test,scripts}` 与 `apps/*/` 下出现 `.js` / `.jsx` / `.d.ts`（排除 `build/` `lib/`
`dist/` 等产物目录）即违反。

**为什么**：无扩展名解析里 `.js` 排在 `.ts` 前面 —— 产物一旦落在源码旁，dev / 构建 / 单测全都在**静默跑旧代码**。
症状是「改了源码没反应」，而类型检查不会报错。

**正例**：类型检查一律 `tsc --noEmit`；产物只落 `dist/`。
**反例**：`tsc` 漏了 `noEmit`，在 `src/` 旁生成 `.js`。

**怎么查**：`./sha.sh standards no-emit`。处置：删掉产物重跑。

## no-vi-mock：测试里禁用 `vi.mock`

**判据**：`apps/diy-app/tests` 下 `vi.mock(` / `vi.mock<` 出现即违反。

**为什么**：`./sha.sh test-unit` 跑 `--no-isolate`（共享模块图，127s → ~13s），而 `vi.mock` 改的是**全局模块表**，
会被先加载的实现静默顶掉 —— 症状是「单独跑绿、一起跑红」，且没有报错指出 mock 没生效。

**正例**：依赖注入 / 传参 / 手写假对象（见 `tests/helpers/renderer-deps.ts`）。
**反例**：`vi.mock('node:fs', () => …)`。
**确实无法注入的**（第三方模块顶层副作用）：把它 inline 进 `vitest.config.ts` 的 `server.deps.inline` 或加 alias，
**不要**回到 `vi.mock`。

**怎么查**：`./sha.sh standards no-vi-mock`。

## local-guard：本机 HTTP / WS 服务必须过本机访问校验

**判据**：

- 本机服务（`apps/diy/server` 的生产 / dev 入口、迁移态 app、`/rpc` 的 WS upgrade、静态资源路由）的每个请求入口
  必须先过 `guardLocalRequest`（`@diy-agent/diy-runtime`）：**Host ∈ {127.0.0.1, localhost, [::1]} 且端口 = req.socket.localPort**；
  有 `Origin` 必须同源、无 `Origin`（curl / 测试）放行。绕过它 = 违反。
- 所有响应带安全头（CSP 含 `frame-ancestors` / `base-uri` / `object-src none`，`nosniff`、`X-Frame-Options: DENY`、`referrer-policy`）。
- 任何「按路径打开 / 列出目录」类端点（如 `/api/open-directory`）必须做**范围闸**（限数据根 / 项目内，`~` 展开后判）；
  不校验路径 = 违反。

**为什么**：本机服务带着 `bash` / 文件读写工具面，浏览器里任意页面都能跨站打它（无鉴权）；
2026-12-28（批 13 / u48）查出 `open-directory` 可被当任意路径开窗用，于是统一收口到一层 host/origin 闸 + 安全头 + 范围闸。
新增 server / 端点**不走这个口子** = 给攻击面开新门。

**正例**：生产 `index.ts`、`dev.ts`、WS `upgrade`、迁移态 app 的 `handle` 全走 `guardLocalRequest`；`isPathInside` / `isPathWithinRoots` 判范围。
**反例**：新加一个 `createServer` 路由直接 handler 不 guard；只 case 里判 `req.headers.host` 两行；新端点把请求里的 path 直接丢给 `shell.openPath`。

**怎么查**（review 动作）：

```bash
rg -n "createServer|guardLocalRequest|checkLocalRequest|rejectLocalUpgrade" apps/diy/server pkgs.ts --glob '!**/dist/**'
rg -n "open-directory|openPath|isPathWithinRoots|isPathInside" apps/diy/server pkgs.ts/app/diy-runtime/src
./sha.sh standards local-guard   # 也可单跑本条的索引自洽
```
