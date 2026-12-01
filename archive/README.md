# archive —— 归档包（不进 workspaces、不参与构建）

这里放**没有消费者、但还想留个参考**的包。原样保留源码与 package.json，**不**出现在根
`package.json` 的 `workspaces` 里，也不在 `tsconfig.all.json` 的 references 里 —— 所以
`./sha.sh build-pkgs`、类型检查、`npm install` 都不会碰它们。

要复活某个包：`git mv archive/pkgs/<名字> pkgs.ts/<原路径>`，再把 workspaces / references 加回去。

| 目录 | 原路径 | 为什么归档 |
|---|---|---|
| `ui-core` | `pkgs.ts/ui/core`（`@diy-agent/ui`） | 零框架声明式 UI 层（Signal/Scope/Component），外部引用 0；solid 渲染层用的是 `ui-kit` |
| `actor` | `pkgs.ts/core/actor` | actor 最小内核，代码引用 0（只有 README/docs 提到） |
| `serial-queue` | `pkgs.ts/core/serial-queue` | 串行队列，引用 0 |
| `flow-backup` | `pkgs.ts/flow_backup` | 工作流内核，自述「已存档，参考用」 |
| `session-store-memory` | `pkgs.ts/agent/store-memory` | 内存会话存储适配器；唯一消费者 bot-config 已删，与 jsonl 同契约 |
