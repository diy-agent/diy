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

| 主题      | 是什么                                              | 文件            |
| --------- | --------------------------------------------------- | --------------- |
| `facts`   | 历史档案：yaml 事实库已退役（内核仅维护参考）       | `facts/facts.md` |
| `facts/cli` | 知识库的读法（vars.docs + fd / rg / read）与写侧   | `facts/cli.md`   |

**取法**（知识库挂在 `vars.docs` 的 `.diy/knowledge` 根；用 `fd` / `rg` / `read`）：

- `fd .diy/knowledge/facts -e md` — 该目录下全部知识
- `read .diy/knowledge/facts/facts.md` — 看正文（历史档案：已退役）
- `rg 关键词 .diy/knowledge` — 跨主题搜

⚠️ **改 `src/node/**`前先看 `read .diy/knowledge/facts/facts.md`** —— 内核规则（`single-impl`（判据只写一份，CLI 与 check 脚本共用 `@diy-agent/facts/node`）、`tasklib-inherit`、`generated`）住 `pkgs.ts/core/facts/` 的测试与注释里；yaml 事实库已退役，不再日常读写。
