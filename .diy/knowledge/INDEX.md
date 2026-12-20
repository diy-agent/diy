# 知识索引

> 自动生成（`@diy-agent/kb` 的 `writeIndex`），**勿手改**。一行一条，点开就是正文。
>
> 项目 diy

## app/

- `diy2-workflow.md` — diy2 的工作流（模板 / 运行 / 工作项 / 推进 / 两个启动入口）（4 节 · 2026-12-04）
- `observability.md` — 健康与观测怎么查（/api/health · diy2 ops health · /metrics · 前端 RUM）（8 节 · 2026-12-15）
- `services.md` — 受管外部服务（Bugsink 这类后台进程）怎么登记 / 起停 / 看状态（diy2 service）（6 节 · 2026-12-15）

## chat/

- `a2ui.md` — A2UI 1.0 聊天吐 UI：a2ui 围栏怎么写 · 18 组件速查 · 绑定与避坑 · 发前校验（8 节 · 2026-12-15）
- `entities.md` — diy2 的存储分层：身份由域表回答 / tasks·projects 真源 / 插件数据归插件；编号与 id 规则（7 节 · 2026-12-16）
- `recent.md` — 为什么 diy2 不投 chat.recent（会话已经 ingest 对话公共日志）（2 节 · 2026-12-16）
- `state.md` — 五个状态机各自的真源：投递 / 轮 / 相位 / 生命周期 / 提问 / 结局，谁权威、谁兜底、读端只走哪一条（4 节 · 2026-12-12）
- `transport.md` — diy2 的传输面：命令与事件都走 /rpc（WebSocket），HTTP 只剩 /api/info 与静态（4 节 · 2026-11-22）

## data/

- `data.md` — 项目里的数据文件（依赖源 / 工作区）（10 节 · 2026-11-22）

## dev/

- `check.md` — 提交前唯一检查入口（1 节 · 2026-11-22）
- `commit.md` — 提交的硬性要求（2 节 · 2026-11-22）
- `context.md` — 上下文固定前缀的规模与构成（历史档案：##404 减负主线的实测与判据，机制已换代）（11 节 · 2026-11-21）
- `migration.md` — 数据迁移（@diy-agent/migration）：版本表语义 / 加表规矩 / 旧库验证（6 节 · 2026-11-28）
- `setup.md` — 开工前的环境准备（worktree / 依赖 / 任务文件写入规矩）（4 节 · 2026-11-29）
- `turn-interrupt.md` — 本机 agent 轮次「未完成」的成因与可辨识度（3 节 · 2026-10-24）

## entry/

- `entry.md` — 实例三态（**先问：操作谁的数据 / 谁看 UI**）（7 节 · 2026-12-20）

## env/

- `diy-env.md` — 运行环境（决定能力开关与缺省行为）（1 节 · 2026-10-21）
- `switch.md` — 环境变量开关（README 里最容易漏写的一档）（2 节 · 2026-10-21）
- `variant.md` — 产物/数据分根用的变体（决定 build/<v> 与 build/<v>/home）（1 节 · 2026-10-23）

## facts/

- `cli.md` — 知识库的读入口（diy2 facts）与写侧（直接改 md + writeIndex）（2 节 · 2026-12-20）
- `find.md` — diy-facts 包内定位：哪个文件管什么（内核 @diy-agent/facts；yaml 库已退役，仅维护参考）（12 节 · 2026-11-21）
- `rule.md` — 事实库硬约束（历史档案：yaml 库已退役，仅内核维护参考）：env 轴 / claim 与 id / 相交匹配 / 单一实现 / 生成物式真源 / 任务级库边界（18 节 · 2026-11-21）

## find/

- `find.md` — 去哪找（各包的职责与路径）（12 节 · 2026-12-20）

## kb/

- `journal.md` — 任务日志 journal.jsonl 的写作约束（author / anchor / 只追加）（2 节 · 2026-10-21）
- `layer.md` — 任务知识的三层划分与归属（body / facts / journal / 流水）（3 节 · 2026-10-22）
- `vocab.md` — 花费计量的词表：usage / cost / settlement / pricing / 看板 各自指什么，别混着叫（6 节 · 2026-11-30）

## model/

- `default.md` — 未指定模型时的缺省选择规则（2 节 · 2026-10-21）
- `model.md` — 本地 agent 测试用什么模型（5 节 · 2026-10-21）

## os/

- `rule.md` — OS 依赖的三层边界与判据：什么该归一、什么必须说不会、成本怎么算（唯一允许假设系统的地方是 src/main/os/**）（8 节 · 2026-10-31）

## plan/

- `acp.md` — ACP（Agent Client Protocol）v1 协议事实与接入要点（6 节 · 2026-10-22）
- `context-placement.md` — 提示词落点研究：缓存前缀 / 三通道 / 易变内容挪出 system 的验收需求（9 节 · 2026-10-22）
- `event-protocol.md` — Agent 事件记录协议（设计已收敛未实现）：七元结构 / type+data / Context Tree / 回放（12 节 · 2026-10-22）

## ref/

- `diy.md` — diy 自己的 ref 镜像实现（diy.yaml 注册 → clone/pull → lock）（6 节 · 2026-11-02）

## rpc/

- `find.md` — diy-rpc 包内定位：核 / 传输（含浏览器）/ CLI 桥 / 发布形态（@diy-agent/rpc 协议内核）（5 节 · 2026-11-22）
- `rule.md` — diy-rpc 硬约束：ESM 扩展名 / 浏览器安全边界 / 发布流程（3 节 · 2026-11-22）

## rule/

- `dev.md` — 本地开发环境与验证：sha.sh check 唯一入口 / 并发禁令 / 实例起停权限 / 新包检查单（worktree 规则的真源在 ~/git/AGENTS.md）（6 节 · 2026-11-22）
- `requirements.md` — 需求与批次用法：需求必属某批（prep → active → closed）；bot 标 done、人点验收；plan / todos / memo 是 bot 内部记录（7 节 · 2026-12-16）

## sha/

- `sha.md` — 项目构建脚本 sha.sh 的机制、改法与 vendor/sha 同步（8 节 · 2026-11-29）

## template/

- `find.md` — diy-template 包内定位：parser / render / scope / analyze / 宿主装配入口（@diy-agent/template 提示词模版引擎）（7 节 · 2026-10-23）
- `rule.md` — diy-template 硬约束：不做表达式语言 / 逐字节保真 / 意图测试优先 / IO 归宿主（4 节 · 2026-10-23）

## where/

- `where.md` — 总入口：什么信息去哪里查（问路，不答值）（14 节 · 2026-12-20）

