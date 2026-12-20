# @diy-agent/template — 提示词模版引擎

> 全仓契约见**仓库根 `AGENTS.md`**。本包是**零依赖纯内核**（不认识文件系统，`include` 由宿主注入
> resolver），Node / 浏览器 / Electron 通用。
>
> 需求真源是意图测试（`tests/intent.template.test.ts` R1–R15 + `tests/parser.test.ts`），`SPEC.md` 只作索引。

## 正文在知识库，本节只留目录

原先写在下面的 11 条正文已整体迁进**项目知识库**（真源 `.diy/knowledge/template/`，多级 markdown；
旧 yaml 事实库 2026-11-19 已退役）。本文件 1.9 KB → 1.6 KB。

| 主题            | 是什么                                                                               | 文件                |
| --------------- | ------------------------------------------------------------------------------------ | ------------------- |
| `template.find` | 包内定位：SPEC / parser+ast / render+trace / scope / analyze / barrel / 宿主装配入口 | `template/find.md`  |
| `template.rule` | 硬约束：**不做表达式语言** / 逐字节保真不转义 / 意图测试优先 / IO 归宿主             | `template/rule.md`  |

**取法**（仓内任意目录跑；`diy2 facts` 按 cwd 找库）：

- `diy2 facts brief template` — 该目录下全部知识 + 每条首句
- `diy2 facts get template/rule#no-expr` — 单节完整正文
- `diy2 facts find 关键词` — 跨主题搜

⚠️ **想给模版加语法前，先 brief 一次 `diy2 facts brief template`**。`no-expr` 那条写着「为什么不支持 `==` / `&&`」
—— 它是决策不是缺口，`SPEC.md` 里有取舍依据。第二容易破的是 `byte-faithful`：模版里**行首缩进会
原样进提示词**（控制标记本身不产出字符），靠缩进排版的美感会在 prompt 里变成多余空白。
