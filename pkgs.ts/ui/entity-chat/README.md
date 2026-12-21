# @diy-agent/entity-chat

实体即对话的 UI 包：**项目 / 任务 / bot 都是对话对象**（Chat / Bot / BotSession）。

- 项目 = 本机目录；项目与任务本体可直接对话
- primary bot 名字 = 容器名（`diy` 项目的 bot 就叫 `diy`）
- bot 可借用（归属不变）或新建（归当前容器）
- 模型目录照 diy 的 provider 结构：`account@provider/model`

## 组成

| 目录                               | 作用                                                                           |
| ---------------------------------- | ------------------------------------------------------------------------------ |
| `src/store.tsx`                    | 壳层：房间列表 / 选择 / 重试连接（挂 `ConversationStore`）                     |
| `src/address.ts`                   | 「现在在看哪儿」：纯函数，`/chat/task/t-001` ↔ `{page,id}`                     |
| `src/nav.ts` + `src/nav/`          | 侧栏四块（置顶/项目/历史/未归属）：`nav/index.ts` 的常量数组 `NAV_SOURCES`       |
| `src/surfaces/shadcn`              | 唯一聊天面（多面注册表 2026-12-21 已删）                                      |
| `src/components`                   | 聊天件：`Markdown` / 代码高亮 / `BotAvatar` / `AskCard` / `RunningIndicator`  |

分组语义只有一份（`@diy-agent/chat-core` 的 `buildTimeline`），状态只有一份
（`ConversationStore`）。

多面的历史（assistant-ui / Astryx / rich 已删）见 `~/.diy2/docs-archive/plans/2026-11-24-surface-parity.md`。

传输：`@diy-agent/chat-transport-rpc` 的 `RpcChatClient`（命令 + 事件都走一条 WebSocket `/rpc`，
断线退避重连）。**命令用 unary，事件是 `chat` server-stream**（见该包的 `src/hub.ts`）；
HTTP 只剩探活 `/api/info` 与静态文件（REST 与 SSE 已于 2026-11-22 删除）。

入口：`EntityChatApp`（页面组件）+ `styles.css`（主题令牌）。

```tsx
import { EntityChatApp } from '@diy-agent/entity-chat';
import '@diy-agent/entity-chat/styles.css';
```

对外还有两类能力（其余内部在实验期不承诺稳定）：

```tsx
// 1. 导航：视图 / 插件只需要「去某个位置」
import { formatAddress, navigate, chatAddressOf } from '@diy-agent/entity-chat';
<a href={formatAddress(chatAddressOf(chat))} onClick={...}>…</a>;
navigate(chatAddressOf(chat)); // 代码级跳转（replace: true 时不堆历史）

```

（侧栏插槽 `registerNavSource` 2026-12-21 已删：全仓只有内建四块，无外部贡献者。）

地址形状：`/chat/<kind>/<local>`（chat id `task:t-001` 的冒号换成路径分隔符）。
刷新直达、可复制、可分享 —— 服务端的 SPA 回退本来就在（dev 的 `appType:'spa'`、
prod 的 `static.ts`）。两个硬约束：首段不能是 `api`（被 JSON 接口接管）、不能与真实
静态文件同名（`/perf.html` 会被直接发出）。

## 语义约定

- 没有 @ → primary 回复；`@名字` → 命中者；`@all` → 全员；bot 之间只能单人 @
- 运行中可插话：发送按钮不会被停止键替换（停止在 `ChatStatusBar`）
- 失败的归属是"那个 bot 的回复"（头像 + 名字 + 错误框），不是"用户消息未送达"
- 长会话：Astryx 用官方 `ChatVirtualizer`，另外两面窗口化 + 滑到顶自动补窗口
