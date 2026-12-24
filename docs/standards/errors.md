# 错误处理规范（errors）

> 主题：异常怎么产生、怎么带信息、怎么到达用户。**总纲见 [`README.md`](./README.md)**。

## error-code：新增异常必须带 code

**判据**：新增 `throw new` 不带 code 即违反（存量按 `LEGACY_THROW_BASELINE` 比例递减）。带 code 的判据，任一条成立即算数：

1. 构造实参里有 `code: …`，如 `new Error(msg, { code: 'fs/disk-full' })`；
2. `new InvariantError('agent/…', detail)` 这类**首参是 code** 的类（`CODE_FIRST_ARG_CLASSES`），且首参必须是**字面量**、合命名约定 —— 写变量等于统计时 grep 不到。

**命名**：`<域>/<kebab-case>`，域取包/模块名（`fs`、`agent`、`catalog`、`rpc` …）。

**为什么**：「每个 throw 点必须带 code」在现状下不可执行 —— 机械全扫会造出一堆 `app/internal-1` 假码，
反而污染「哪类 unknown 最该被识别」的频次统计。所以改成棘轮：老代码按文件钉数、只减；新代码没有存量可推。

- **扫描范围**：`apps/diy-app/src`（`.tsx` 不扫 —— 手写 lexer 不认 JSX，假阴性比不扫更糟）。
- **逃生口**：`// error-code-ok: <非空理由>`。
- **别改成整文件豁免** —— 那会让新代码永远不被拦。

**正例**：`throw new CatalogError('catalog/invalid-config', \`${path} 解析失败：${msg}\`, path)`。
**反例**：`throw new Error('解析失败')`。

**怎么查**：`./sha.sh standards error-code`（`--by-file` 出每文件计数、`--list` 只列，透传）。
判据细节与历史见 `rule.err-triage`（`rg err-triage .diy/knowledge/rule` / `read .diy/knowledge/rule/rule.md`）。

## error-surface：错误的出口是结构化字段，永不解析正文

**判据**：一条错误要「被程序判断」时，必须读它的 **code / 结构化字段**，不许匹配 `message` 文本、
不许 `String(err).includes(…)`、不许让 agent 从正文里猜。反过来，给人看的 message 可以自由改字，**不许**因为
文案被改就换了行为。

**为什么**：文案是给人看的，随时会为了说清楚而重写；一旦有代码依赖文案，改文案就变成隐性破坏。
这是「能机器判的别靠人」在错误链上的同一条原则。

**正例**：UI / RPC 按 `err.code === 'catalog/invalid-config'` 分支；RPC 回包把 code 与 message 分开传。
**反例**：`if (err.message.includes('没有账号')) …`；前端用字符串前缀判断「是不是限流」。

**怎么查**（review 动作）：

```bash
rg -n "\.message\.(includes|startsWith|match)\(|String\(.*err.*\)\.includes" --glob '!node_modules' --glob '!**/tests/**'
```

命中处逐条判断：是「给人看」，还是「给程序判」？后者改成读 code。
