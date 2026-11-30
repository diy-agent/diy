---
desc: 花费计量的词表：usage / cost / settlement / pricing / 看板 各自指什么，别混着叫
updated: 2026-11-30
---

## usage

token 用量（input / output / cacheRead / cacheWrite 四桶），**不含钱**。落在 `turn_settlements.usage`。反例：把「$0.8 的 usage」说成 usage —— 那是 cost

## cost

一轮的**花费金额**（USD），= usage × 价目 × 峰谷倍率，落 `turn_settlements.cost`。反例：「用量统计」不是 cost 统计；「token 花了多少」问的是 usage

## settlement

一轮收尾落盘的**结算记录**（表 `turn_settlements`）：usage + cost + pricing + 工具调用数 + 收尾原因。反例：不叫 turn_facts（旧名，已废弃，别再出现在新代码/新对话里）

## pricing

**计价快照**：当时用的 provider / modelId / 峰谷倍率 / 四档单价。它解释「这个 cost 是怎么算出来的」，本身不是金额。反例：pricing 里的 rates 不是「本轮花了多少钱」

## board

**看板** = 把 settlement 聚合出来给人看的界面（工作台 `/usage/all`）；命令出口 `diy2 usage summary` 与它**同一份数**（都走 `usageSummary`）。反例：board 不是表名、也不是接口名

## cache-only

**没有 cacheReadTokens 的轮不算钱**（2026-11-30 用户裁）：老采集没有缓存桶，缓存读会按普通输入价算（偏高一个量级），混进统计就是偏差。这类轮只计 token 与 `unpricedTurns`（usage 是真的，钱不算）
