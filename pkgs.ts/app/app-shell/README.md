# @diy-agent/app-shell

Electron 薄壳的**主进程装配层**：userData 顺序、单实例锁、窗口安全默认、CDP、server 探活、退出收尾。
与业务无关（不 import 任何 app 业务包 / rpc / workbench-shell / React）。

设计依据：`docs/plans/2026-12-26-app-shell.md`。

## 用法（consumer 只给 server 适配器 + 钩子）

```ts
import { app } from 'electron';
import { earlyHomeOf, launchAppShell, setAppUserDataEarly } from '@diy-agent/app-shell';

const home = earlyHomeOf(argv, defaultHome);
setAppUserDataEarly(join(home, 'electron_user_data')); // 顶层同步；同时设 userData + sessionData
await launchAppShell({
    name: 'app',
    home,
    server: {
        start: async ({ win, home }) => ({ url: 'http://127.0.0.1:1234', stop: () => {/* 收尾 */} }),
        // probe 可省：缺省总 start；给了 = 同数据根已有实例则复用
    },
    onBeforeLoad: () => {/* 证书 / 站点桥等首屏前钩子 */},
});
```

时序：`setAppUserDataEarly` → 单实例锁 → `preReady` → whenReady → `createWindow` → `probe?` →
`start({win,home,argv})` → `onBeforeLoad` → `loadURL` → `onReady` → 退出收尾（只 stop 自己 start 的）。

## 依赖白名单

- 运行时：`electron` 提供的 `app` / `BrowserWindow` / `dialog` / `shell`；node 内建。
- **禁止**：任何 `@diy-agent/*` 业务包、React、`@diy-agent/rpc`。
