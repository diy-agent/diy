---
desc: 为什么 diy2 不投 chat.recent（会话已经 ingest 对话公共日志）
updated: 2026-12-16
---

## decision

diy1 的 `room.recent` = 「自上次以来别人的发言」变量单元，让模型在开口前知道其他人刚说了什么。diy2 的每个 `TurnEngine` 已经把对话公共日志 `ingest` 进自己的 transcript —— 别人的发言本来就在历史里，再投一份 `chat.recent` 是重复。**diy2 只投 `chat.members`（对话成员：名字 / @ 键 / 是否主人格），不投 recent。** 若将来改变 ingest 语义（例如只保留结论），再重新评估。

（2026-11-20 用户确认）

## 2026-12-16 补充：变量 path 现在叫 `chat.*`；`chat.members` 是遗留名字

#10（room→chat 改名）之后 `pkgs.ts/agent/context/src/delivery.ts` 里的变量 path 是
`chat.members` / `chat.recent`（不再是 `room.*`）。注意 `chat.members` 是**变量树里还叫这个**
（模型可见契约，改名要单独评估）—— 一房一 bot 之后没有「成员」这个实体、也没有成员表：
这个单元的 list 恒一项 = 自己。本文件里的 `chat.recent` / `chat.members` 说的是变量名，
别照它去代码里找 room 或成员表。
