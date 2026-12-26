# diy UI 架构（现行）

> 2026-11-10 定稿。**这一版不再讨论选型** —— 选型结论在已归档的
> `~/.diy/docs-archive/plans/2026-11-10-ui-framework-eval.md` 里（React 19 加权 4.35，
> Solid 4.20，差距在生态与 agent 写码正确率，不在运行时）。本文只写**现在按什么做**、
> **为什么这么分层**、以及**踩过的坑变成的规则**，给后面写 UI 的人（和 agent）照抄。

## 1. 一句话

**React 19 只做投影；状态层与 React 无关；组件层以 headless 原语 + 自有设计令牌为准；UI 与 core 之间只有 rpc。**

## 2. 四层，从上到下

| 层 | 是什么 | 放哪 | 依赖方向 |
|---|---|---|---|
| **页面/装配** | 窗口、preload、index.html、打包入口 | `apps/<app>/`（**只装配，不写业务 UI**） | → UI 包 → core（仅类型） |
| **UI 包** | React 组件、无框架 store、领域 rpc 客户端 | 主仓 `pkgs.ts/ui/chat-page`（= diy2 的 UI 包）；dev 参照实现在 `~/git/diy/_diy/pkgs/dev-ui` | → core **只 import 类型** |
| **UI 骨架（renderer）** | 标题栏 + 区域布局 + `page / area / view` 模型（纯展示，零业务） | `pkgs.ts/ui/workbench-shell` | ← app 的 UI 包用 |
| **壳（Electron 主进程）** | 窗口、单实例锁、拉起/复用服务端、CDP（通用装配待抽 `@diy-agent/app-shell`，见 §6） | `pkgs.ts/app/<app>`、`apps/<app>` | ← apps 用，不反向依赖 |
| **core** | 数据与规则（快照、启停、git/fs 编排） | `pkgs/dev-core`、`pkgs.ts/ui/*/api.ts` | 不知道 React 存在 |

参照实现：DeepSeek harness（本机 `~/git-ref/deepseek-harness`）的 `packages/client/{store,ui-slots,ui-renderer}`
就是同一套三层拆分，已在生产验证。

⚠️ 路径注意（##526）：本文 §2 / §5.1 里的 `apps/<app>/`、`pkgs/dev-ui`、`pkgs/dev-core` 描述的是
**dev 启动器**（另一个 checkout：`~/git/diy/_diy`）。主仓 `diy/` 里只有 `apps/chat`，它的 UI 包是
`pkgs.ts/ui/chat-page`（`src/{store.ts,client.ts,renderer-react.tsx,ui/*.tsx,react.css}`）。

### 2.1 UI 包内部的固定三件套

```
<app>-ui/src
├── store.ts      无框架快照仓库：不可变快照 / 整体替换 / 变更广播
├── client.ts     **领域式 rpc 客户端**：方法名与入参形状只在这一个文件里
├── renderer-react.tsx  页面投影（订阅 store；组件只谈业务语义，不写 rpc 字符串）
├── ui/*.tsx      shadcn 组件（源码引入）
├── react.css     tailwind 入口 + M3 令牌桥（@source 由使用方声明）
└── slots.ts      扩展点注册表（只有需要插件 UI 的 app 才有）
```

**组件里不许出现 `invoke("start", …)` 这类字符串方法名** —— 一律走 `client.ts`。理由：core 改协议时
要在**编译期**报错，而不是运行期在某个按钮里静默失败（本轮真踩过：`Unknown method` 只在点开页签时才炸）。

## 3. 组件与视觉

| 关注点 | 现行做法 |
|---|---|
| 行为 / 无障碍 | `@base-ui/react`（headless；Radix 为历史备选） |
| 组件来源 | shadcn 式**源码引入**（组件落自己仓库，密度随手改），不引带固定视觉的成套库 |
| 视觉真源 | **M3 令牌**：`@diy-agent/ui-design`（`pkgs.ts/ui/design`，seed → CSS 生成，见 §5.1），`@material/web` 与 tailwind 共用；shadcn 组件层的 `styles.css` / `themes.css` 提供语义变量名，宿主按同一批变量覆盖成 M3 配色 |
| 样式 | Tailwind v4（`@theme inline` 把 `--md-sys-color-*` 映射成 `bg-surface` 这类工具类） |
| 密度 | compact / comfortable / spacious 三档 Token（IDE 类界面缺省 compact） |
| 重活 | Monaco（编辑）、xterm.js（终端）、TanStack Table + Virtual（大表）、dockview（分屏，待 POC） |
| 过渡期可选件 | `@material/web`（M3 控件）、Web Awesome（card/tree/split-panel）——**已引入但不作默认**，只为省掉个别成品件 |

### 3.1 shadcn 怎么接（##526 落地）

- 组件**源码进仓**（`chat-page/src/ui/*.tsx`，`base-nova` = Base UI 变体），不装成套库；
- 需要 `cn()`（`clsx` + `tailwind-merge`）与 tailwind 工具类 —— 构建见 §2.1 的 `react.css`；
- **令牌桥**是唯一定制点：`react.css` 的 `@theme inline` 把 shadcn 的
  `--background / --primary / --border / --ring / --radius-*` 指到 `--md-sys-color-*`，
  组件源码不动就套上 M3；
- 坑：包内没有 `@/` alias（esbuild 不解析 tsconfig paths）⇒ 组件间一律相对 import；
  shadcn 默认 `h-9 px-4` 是 comfortable 密度，IDE 类界面用 `size="xs"`（h-7）那一档。

> 标注：`@material/web` + Web Awesome 的组合，最初是「Solid / diy-ui 用不了 JSX 生态」时代的折中。
> React 19 已原生支持 custom elements，这条约束消失 —— 新页面**优先** base-ui + 自有组件，
> 需要成品件时再单独引，不要在整页上铺 WC。

## 4. 与 core 的边界

- UI 包对 core **只 import 类型**（`import type … from "@diy-agent/<core>/shared"`，编译后擦除）。
- 唯一的运行时依赖是 schema 类包（如 `dev-fs/api`）——它走 preload 递出的 transport，不经 page 桥。
- 所有读写都过 rpc：page 桥（`page:invoke`）或专用 rpc 服务；UI 不碰 fs / 进程。
- 好处：UI 包可换宿主（HTTP / 进程外插件 / 终端渲染），核心不动。

## 5. 实操经验：这一轮重构踩的坑 → 规则

### 5.1 M3 令牌要**生成**，不要手抄

- `design/src/gen/**` 是**生成物**（`ref-palette.css` / `sys-color.css`），由 `./sha.sh gen` 从 seed 重算，
  `./sha.sh check` 逐字节比对是否过期。
- 用 `MaterialDynamicColors` + `SchemeTonalSpot` 拿**全部 49 个**语义角色；`theme.schemes.*` 只有 29 个，
  缺 `surface-container-*` / `*-fixed` 系列，组件会退回内置灰。
- 目录分层：`gen/`（生成物）· `base/`（M3 规范常量：shape/motion/elevation/typography）· `diy/`（我们自己的覆盖）。
  **别把生成物和自己的 CSS 混在一层**。

### 5.2 Tailwind 与库的分工

- 库里的 CSS **不要内建 `@source`**：它按库文件位置解析，扫不到使用方的组件；`@source` 由使用方声明。
- `@layer` 排序声明只留一处（库入口），重复声明会让排序漂移。
- 自定义 `@utility` 不要覆盖数值间距（`--value(--spacing-*)` 会顶掉 `p-4`）；M3 上游**没有** space token，
  需要间距尺度就自己显式定义 `--spacing-*`，别引用不存在的 `--md-sys-space-*`。

### 5.3 React 的四个硬规则（本轮的 3 次白屏全中）

1. **hook 只能在组件/自定义 hook 里**：写在模块顶层 ⇒ `Cannot read properties of null (reading 'useState')`。
2. **`useSyncExternalStore` 的选择器必须返回稳定引用**：`s?.lines ?? []` 每次新建数组 ⇒ 认为快照一直变 ⇒
   无限重渲染（React error #185）。空数组用模块级常量；派生列表放 `useMemo`。
3. **传给 effect/hook 的函数要 `useCallback`**：内联箭头每次渲染都是新引用 ⇒ effect 反复重跑 ⇒
   `setState` 循环（现象同样是白屏，但报错信息完全不同）。
4. **订阅只在一个地方**：`useStoreSlice(store, selector)` 是唯一桥；业务组件不写 `subscribe`。

### 5.4 构建链（esbuild + tailwind，不用 vite 也能跑）

- JSX：`esbuild --jsx=automatic`（React 19 automatic runtime）。
- 样式：走 `@tailwindcss/vite` 插件（两个 app 都是）；`@tailwindcss/cli` 已于 2026-11-28 移除 —— 全仓没有调用点（它从前服务于已删掉的 `apps/chat`），连带去掉原生依赖 `@parcel/watcher`。
- TS 要 `declare module "*.css"`（副作用 import 否则报 TS2882），并把它加进 tsconfig 的 `include`。
- `package.json` 的 `exports` 键必须以 `./` 开头 —— 少一个点，esbuild 直接报「无法解析」。

### 5.5 实例运行空间（dev 与 diy-app 同构）

- **独占粒度 = 数据根**：`app.setPath("userData", <home>/electron_user_data)` 必须在
  `requestSingleInstanceLock()` 与 `whenReady()` **之前**；锁按 userData 分家，天然「一个数据根一个实例」。
- 拿不到锁要打印**为什么 + 下一步**（`lockAdvice()` 区分活实例 / 陈旧锁 / 跨机锁），不要静默退出。
- **CDP 端口不写死**：缺省 `0` 让 Chromium 挑，实际端口从 `<userData>/DevToolsActivePort` 读
  （原 `@diy-agent/workbench` 的 `cdp.ts`，该包 2026-12-14 已删；规则随 app-shell 抽取带过去，
  见 `docs/plans/2026-12-26-app-shell.md`）。写死时第二个实例 `bind() failed`，CDP 静默不可用。
- 对外发现面：只开 `/ping`（无鉴权、缺省绑回环），拿到端口后 `updateSelfRecord({ pingPort })` 回填注册表。

## 6. 现状与待办（2026-12-26 重核）

> 2026-12-14（#73）删掉了 diy-app 时代零消费者的包：`@diy-agent/workbench-plugin`、
> `@diy-agent/workbench-dock`、`@diy-agent/workbench-ui`、`@diy-agent/workbench`（旧 Electron 主进程壳）
> 与 `@diy-agent/ui-design`（跨包视觉令牌生成）。
> 当下**公共层只有三个包**：`@diy-agent/ui-shadcn`（0.1.1，组件 + 语义变量）、
> `@diy-agent/workbench-shell`（0.1.1，纯 renderer 骨架）、`@diy-agent/rpc`（0.2.1，声明式 RPC + 传输）。
> 三者都在 `scripts/publish-targets.mjs` 清单里，已发布到 npm。

| 项 | 状态 |
|---|---|
| 公共三包（ui-shadcn / workbench-shell / rpc）npm 发布 | ✅ 0.1.1 / 0.1.1 / 0.2.1；已被跨 app 消费（私有 consumer app：web / app / cli 三形态） |
| `workbench-shell` renderer 骨架（Window / Workbench / 五槽位 page / definePage·defineView / swipe / semantic） | ✅ 3.6k 行；依赖白名单 react / lucide-react / ui-shadcn / motion，零业务；barrel 对 renderer 安全 |
| diy2 的 workbench 装配（`apps/diy2/src/workbench/`） | ✅ 页面模板与视图全在宿主侧；workbench-shell 不提供业务页 |
| `apps/diy` Electron 薄壳（数据根 → userData → 单实例锁 → 拉起/复用 server 子进程 → loadURL） | ✅ 纯函数层在 `pkgs.ts/app/diy/src/shell.ts`（不 import electron，可单测） |
| 视觉真源 | ✅ `ui-shadcn` 的 `styles.css` / `themes.css` 语义变量（`ui-design` 已删） |
| 跨 app 装配层 `@diy-agent/app-shell`（userData 顺序 / 单实例锁 / 窗口 / CDP / 探活 / 收尾） | ✅ 已发布，diy 与私有 consumer app 两个 consumer 接入（设计草稿 `docs/plans/2026-12-26-app-shell.md`） |
| CDP 端口 0 + `DevToolsActivePort` | ⏳ 原 `workbench/cdp.ts` 随包删除；纳入 app-shell 抽取，不各 app 重写 |
| 插件机制（manifest / registry） | ⛔ 不做大一统 `workbench-plugin`：服务端能力走 `@diy-agent/rpc` 的 service 前缀挂载，页面/视图走装配期 `defineView`；等真实消费者再议 |
| diy2 的 tailwind 构建 | ✅ 走 `@tailwindcss/vite`（`apps/diy2/vite.config.ts`），2026-11-28 删掉无调用点的 `@tailwindcss/cli` |
| `@diy-agent/ui`（旧 diy-ui 运行时）/ `@material/web` 残留 / dockview 分屏 | 🗑 旧运行时已无使用方（按零消费者清）；dockview 未做，暂不做 |
| dev 启动器（`~/git/diy/_diy`：`pkgs/dev-ui` / `pkgs/dev-core`） | 不在本仓（§2 / §5.1 描述的是那个 checkout）；旧 `diy-app` / `diy-ui` 已清 |

## 7. 新 app 的落地清单

1. **分层固定**：`<app>-core`（领域模型 + `RpcSchema` apiDef + handler）→ `<app>-server`（http / WS 装配、业务宿主）→ `<app>-ui`（store / client / pages / views）→ `apps/<app>` 或 `apps/<app>-{web,app,cli}`（只装配）。协议定义只放 core；组件里不出现 RPC 字符串（一律走 `client.ts`）。
2. **UI 包**：`store.ts`（无框架快照）、`client.ts`（唯一协议面：`createTypedClient(binding, apiDef, { prefix })`）、`pages.tsx`（`definePage` / `defineView` 装配；页面模板与导航本体都在 app 侧）、`views/`。视觉只吃 `@diy-agent/ui-shadcn`（语义变量 + `cn()`）。
3. **服务端能力**：用 `@diy-agent/rpc` 声明（`RpcSchema.group`），`bind` 到同一 server、按前缀挂载；前端同源 `/rpc`（WS）+ 静态 UI 同端口（一个 `startServer` 同时服务 web / app / cli）。**不要**为插件另造 manifest / registry。
4. **壳只装配**：web 壳 = vite 配置 + 一行 `mount<App>Ui`；Electron 壳 = 薄入口调 `launchAppShell`（过渡期照 `pkgs.ts/app/diy` / `apps/app` 抄）；单实例锁按数据根（userData 在 `whenReady` / `requestSingleInstanceLock` 之前设）；窗口 / CDP / 探活 / 收尾交给 app-shell，各 app 不复制。
5. **站点 / 浏览器内应类宿主**：留在 app 自己的 `BrowserHost` / `CaptureBus`（Electron 用内嵌宿主，web 用 CDP 外部 Chrome）；页面桥只保留一份契约，CDP 与 preload 共用（私有 consumer app 的站点桥经验）。
6. **调试用组件隔离挂载**：`?view=<id>` 单视图挂载（不挂整套 Workbench）——组件级调试、HMR 只重编一页（私有 consumer app 的隔离挂载经验）。
7. **边界判据**：renderer 不 import barrel（`./sha.sh standards renderer-boundary`）；壳只 import 装配库 + UI 包，不 import core / server；跨 app 公共件至少两个 app 消费才下沉。
   - 暂不在 `workbench-shell` 加 `renderOverride` / `customLayout` 扩展点：自定义布局的页面以「Page 级组件 + 复用 Window / 主题 / 快捷键」实现，不破坏固定槽位模型（`workbench-shell/src/model.ts`）；真有 2 个 app consumer 再抽象。
   - 插件路线：① 内部装配（`defineView` + `@diy-agent/rpc` service 编译期注册，现在这样）→ ② 受信任扩展 manifest → ③ 第三方权限/隔离；铁律 **View 注册权 ≠ RPC 调用权**，不向插件开放 Electron API（详细取舍见 `docs/plans/2026-12-26-app-shell.md` §11）。
8. 写页面先想三件事：**数据从哪个 store 来、扩展点要不要 Slot、这个动作属于哪个 client 方法**。
