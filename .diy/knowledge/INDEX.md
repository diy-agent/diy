# 知识索引

> 自动生成（`@diy-agent/kb` 的 `writeIndex`），**勿手改**。一行一条，点开就是正文。
>
> 项目 diy

## app/

- `observability.md` — 健康与观测怎么查（/api/health · diy ops health · /metrics · 前端 RUM）（8 节 · 2026-12-15）
- `services.md` — 受管外部服务（Bugsink 这类后台进程）怎么登记 / 起停 / 看状态（diy service）（6 节 · 2026-12-15）

## chat/

- `a2ui.md` — A2UI 1.0 聊天吐 UI：a2ui 围栏怎么写 · 18 组件速查 · 绑定与避坑 · 发前校验（8 节 · 2026-12-22）
- `entities.md` — diy2 的存储分层：身份由域表回答 / tasks·projects 真源 / 插件数据归插件；编号与 id 规则（8 节 · 2026-12-16）
- `state.md` — 五个状态机各自的真源：投递 / 轮 / 相位 / 生命周期 / 提问 / 结局，谁权威、谁兜底、读端只走哪一条（4 节 · 2026-12-12）
- `transport.md` — diy2 的传输面：命令与事件都走 /rpc（WebSocket），HTTP 只剩 /api/info 与静态；不投 chat.recent（6 节 · 2026-12-23）

## data/

- `data.md` — 项目里的数据文件（依赖源 / 工作区）（10 节 · 2026-11-22）

## dev/

- `context.md` — 缓存经济学：一步的钱由 cacheHit 决定（命中/未命中 ≈18× 价差）+ 三条推论（1 节 · 2026-12-23）
- `migration.md` — 数据迁移（@diy-agent/migration）：版本表语义 / 加表规矩 / 旧库验证（8 节 · 2026-12-21）
- `setup.md` — 开工准备与提交：sync / hooks-path / 检查入口 / 提交签名与收尾 / 示例数据规矩（7 节 · 2026-12-23）
- `turn-interrupt.md` — 本机 agent 轮次「未完成」的成因与可辨识度（3 节 · 2026-10-24）

## entry/

- `entry.md` — 实例三态（**先问：操作谁的数据 / 谁看 UI**）（7 节 · 2026-12-20）

## env/

- `env.md` — 运行环境与开关（DIY_ENV 取值 / DIY_AUTO_SYNC / variant 分根）（3 节 · 2026-12-23）

## facts/

- `cli.md` — 知识库的读法（vars.docs 挂载树 + fd / rg / read）与写侧（直接改 md + writeIndex）（2 节 · 2026-12-22）
- `facts.md` — 历史档案：yaml 事实库已退役（内核 @diy-agent/facts 代码暂留、无数据消费者）（1 节 · 2026-12-23）

## kb/

- `journal.md` — 任务日志 journal.jsonl 的写作约束（author / anchor / 只追加）（2 节 · 2026-10-21）
- `vocab.md` — 花费计量的词表：usage / cost / settlement / pricing / 看板 各自指什么，别混着叫（6 节 · 2026-11-30）

## model/

- `model.md` — 本地 agent 测试用什么模型（allowed / default / free / reasoning / truth）（7 节 · 2026-12-23）

## ref/

- `diy.md` — diy 自己的 ref 镜像实现（diy.yaml 注册 → clone/pull → lock）（6 节 · 2026-11-02）

## rpc/

- `rpc.md` — diy-rpc：包内定位（cli / core / entry / publish / transport）+ 硬约束（browser / esm-ext / publish-flow）（8 节 · 2026-12-23）

## rule/

- `dev.md` — 本地开发环境与验证：sha.sh check 唯一入口 / 并发禁令 / 实例起停权限 / 新包检查单（worktree 规则的真源在 ~/git/AGENTS.md）（6 节 · 2026-11-22）
- `workitems.md` — WorkItem与批次用法：WorkItem必属某批；批状态按内容派生（未开始 / 进行中 / 待验收 / 已收）；bot 标 done、人点验收；plan / todos 是 bot 内部记录（日志写 journal）（9 节 · 2026-12-22）

## sha/

- `sha.md` — 项目构建脚本 sha.sh 的机制、改法与 vendor/sha 同步（8 节 · 2026-12-20）

## template/

- `template.md` — diy-template：包内定位 + 硬约束（no-expr / byte-faithful / intent-first / host-owns-io）（11 节 · 2026-12-23）

## where/

- `where.md` — 总入口：什么信息去哪里查（问路）+ 各包定位（pkg-*）（26 节 · 2026-12-23）

