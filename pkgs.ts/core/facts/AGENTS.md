# diy-facts — 事实库内核

> 定位：**纯内核**（`src/**`：零依赖 / 不 IO / 不取时间）+ **存储层子入口**（`@diy-agent/facts/node`：读真源 / 校验 / 事务写入）。
> CLI/RPC 在消费侧（diy-app 的 `services/facts-store.ts`）；`scripts/facts-index.mts` 只是它的薄壳。
>
> 依赖方向 **`diy-app → diy-facts`**，反向不成立（落盘原语因此各自持有一份，见 `facts.find#atomic-write`）。
>
> 需求真源是测试：`tests/*.test.ts`（判据压 `tests/fixtures/real.ts` 的真样例，不编例子）。

## 正文在知识库，本节只留目录

原先写在下面的 19 条正文已整体迁进**项目知识库**（真源 `.diy/knowledge/facts/`，多级 markdown；
旧 yaml 事实库 2026-11-19 已退役，该目录现标为历史档案，仅内核维护参考）。本文件 3.9 KB → 1.8 KB。

| 主题         | 是什么                                                                                | 文件            |
| ------------ | ------------------------------------------------------------------------------------- | --------------- |
| `facts.find` | 包内定位：哪个文件管什么 / 判据归谁 / 落盘原语                                        | `facts/find.md` |
| `facts.rule` | 硬约束：env 轴 / claim 与 id 分工 / 相交匹配 / 单一实现 / 生成物式真源 / 任务级库边界 | `facts/rule.md` |

**取法**（知识库挂在 `vars.docs` 的 `.diy/knowledge` 根；用 `fd` / `rg` / `read`）：

- `fd .diy/knowledge/facts -e md` — 该目录下全部知识，据此决定展开哪条
- `read .diy/knowledge/facts/rule.md` — 看正文（`tasklib-inherit` 一节）
- `rg 关键词 .diy/knowledge` — 跨主题搜

⚠️ **改 `src/node/**`前至少看一次 `read .diy/knowledge/facts/rule.md`** —— 尤其是 `single-impl`（判据只写一份，CLI 与 check 脚本共用 `@diy-agent/facts/node`）、`tasklib-inherit`（继承只持续到本地词表诞生）、`generated`（真源是生成物，手改格式会被下一次 submit 冲掉）。这三条破了不出红，只出难查的诡异。
