---
desc: diy-template：包内定位 + 硬约束（no-expr / byte-faithful / intent-first / host-owns-io）
updated: 2026-12-23
---

## analyze

`src/analyze.ts`：静态分析（变量契约、lint 视图、循环引用推导的数据源）

（见 818d342a:pkgs.ts/core/template/AGENTS.md:11）

## entry

`src/index.ts` barrel 导出（消费者只看这一份）

（见 818d342a:pkgs.ts/core/template/AGENTS.md:12）

## host

宿主侧接入：现行消费方在 `pkgs.ts/agent/context`（`@diy-agent/template` 渲染）；旧 `apps/diy-app` 的装配入口已随 diy1 清理

（见 818d342a:pkgs.ts/core/template/AGENTS.md:13）

## parser

`src/parser.ts` + `src/ast.ts`：模版文本 → AST（两种正交概念：`parse` 与 `encode`，本包只做 parse）

（见 818d342a:pkgs.ts/core/template/AGENTS.md:8）

## render

`src/render.ts`：`render` / `renderWithTrace`（trace 供提示词试验场的高亮联动）

（见 818d342a:pkgs.ts/core/template/AGENTS.md:9）

## scope

`src/scope.ts`：作用域求值（`globals` 点路径 vs `.` 前缀的动态作用域）

（见 818d342a:pkgs.ts/core/template/AGENTS.md:10）

## spec

`SPEC.md` **决策记录**（为什么换引擎、明确不做哪些语法）；需求真源是 `tests/intent.template.test.ts`（R1–R15）与 `tests/parser.test.ts`

（见 818d342a:pkgs.ts/core/template/AGENTS.md:7）

## byte-faithful

**逐字节保真、不转义**：控制标记单独占行时不产出任何字符（故可自由缩进表达嵌套），但**输出文本必须顶格**（行首缩进会原样进提示词）；空行是内容不是排版

（见 818d342a:pkgs.ts/core/template/AGENTS.md:18）

## host-owns-io

本包**不碰文件系统 / Node API**（零依赖纯内核，Node / 浏览器 / Electron 通用）；`include` 的路径解析与读取一律由宿主注入的 `IncludeResolver` 提供

（见 818d342a:pkgs.ts/core/template/AGENTS.md:20）

## intent-first

需求真源是意图测试：新增需求**先写意图测试再补实现**，`SPEC.md` 只作索引与背景

（见 818d342a:pkgs.ts/core/template/AGENTS.md:19）

## no-expr

**刻意不做表达式语言**（无 `==` / `&&` / 算术 / `?.` / `??` / filter / `with` / `../` / `@root`）：现存条件全部是「非空 / 存在 / 取反」，枚举判断用**谓词物化**覆盖。**加语法前先读 `SPEC.md` 的取舍依据** —— 这不是遗漏，是设计选择

（见 818d342a:pkgs.ts/core/template/AGENTS.md:17）
