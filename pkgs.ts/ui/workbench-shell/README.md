# @diy-agent/workbench-shell

工作台 **UI 壳骨架**（纯展示）：窗口标题栏 + 槽位/区域布局 + page/area/view 模型。

## 它是什么

diy2 的工作台界面原先住在 `apps/diy2/src/workbench/` 里（1534 行 TS + 921 行 CSS），其中
`window.tsx` / `AreaHost.tsx` / `model.ts` / `glyphs.tsx` 本来零业务，却因为「不是包」
没法给第二个 app 用。这个包就是那四份的搬家 + 三处解耦（##531）。

## 依赖白名单

`react` / `lucide-react` / `@diy-agent/ui-shadcn`。

**禁止**：`entity-chat` / `chat-core` / `rpc` / `dev-core` —— 壳不认识业务。加了就等于把它
退回成 diy2 的私有件（`apps/diy2/src/workbench/App.tsx` 头部记过这条教训）。

## 导出面

```ts
import {
    area, definePage, defineView,            // 页 / 区域 / 视图模型
    usePageWorkbench, Workbench, useWb,      // 布局渲染 + 区域控制面
    Window, useChrome, combineWindow,        // 标题栏 + 贡献合并
    FarGlyph,
    type PageDef, type AreaDef, type ViewDef, type AreaSlot, type WbApi,
} from '@diy-agent/workbench-shell';
import '@diy-agent/workbench-shell/theme.css';
```

宿主侧三件事（都写在 `apps/diy2/src/workbench/` 的用法里）：

1. **页模板**：`definePage({ type, title, center, sides })`。
2. **视图**：`defineView({ id, title, placement, render })`；`render` 里画什么都由宿主决定。
3. **装配**：

```tsx
<Workbench
    api={usePageWorkbench(page, views, materializeView)}
    views={views}
    navRail={nav}                 // 导航本体（壳不画导航）
    global={contributions}        // 全局按钮（壳不解释）
    chrome={chrome} onChromeChange={setChrome}
    title={room ? roomTitle(room) : null}   // 面包屑：宿主算好传进来
    areaSlots={[{ id: 'detail', title: '详情' }, ...]}  // 可选：固定区域按钮清单
/>
```

- `title`：壳不认识它是房间名还是项目名，只负责摆。
- `areaSlots`：缺省 = 本页模板的四边区域；给清单 = 跨页固定（本页没有的置灰占位）。
  diy2 用它实现「切页时按钮不跳」。

## 主题契约

`theme.css` 把 `--wb-*` 定义在 `body` 上并映射到 shadcn 语义变量
（`--background` / `--muted` / `--border` / `--foreground` / `--primary`），每个都带中性兜底。
宿主装了 `@diy-agent/ui-shadcn` 就有自己的主题色；没有则是白底黑字，至少看得见。

## 与其它 workbench 包的关系

| 包 | 是什么 |
|---|---|
| `@diy-agent/workbench` | Electron 主进程壳（窗口 / IPC / 插件 loader），只 main 用 |
| `@diy-agent/workbench-shell`（本包） | **renderer 侧的 UI 骨架**：标题栏 + 区域布局 |
| `@diy-agent/workbench-ui` | 旧的手写 DOM 布局骨架（与 AreaHost 是两套真源，已停用，待归档） |
| `@diy-agent/workbench-dock` | dockview 区域树引擎（实验，另一条路线） |
| `@diy-agent/workbench-plugin` | 插件契约（manifest / registry） |
