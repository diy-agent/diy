# 页面助手调用面：api.page.* + 薄工具 + opt-in page.eval（批 5）

> 状态：草稿（批 5 u20–u22 实现记录；等验收）

背景：页面助手已有 `read_page` / `guide_page` / `act_page` / `list_capabilities` / `call_capability`
（单步工具）；批 4 的 `wait.*` 已给「等」的通用原语。这次补两件：

1. **`api.page.*`（u20）** —— 把同一份 `PageA11yBridge` 暴露给 `run_code`，让一次模型往返里能
   `snapshot → act → guide → callCapability` 多步编排（工具保持单步薄壳，描述写明分工，u21）。
2. **`page.eval` / `eval_page`（u22）** —— opt-in 的浏览器内 JS 执行（Playwright `page.evaluate` 形状）。
   结论：**能做，但不是安全沙箱；因此做成多层 opt-in**。

## 契约

| `api.page.*` | 对应工具 | 行为 |
|---|---|---|
| `snapshot({})` | `read_page` | Sightline a11y 大纲（`{ snapshot }`） |
| `guide({ text?, note?, steps?, focus? })` | `guide_page` | driver.js 高亮 + 气泡（同返回形状） |
| `act({ action, target?, index?, text?, option?, down?, pages? })` | `act_page` | 稳定目标现解析 + 唯一性 / 可见性 / 可操作校验 |
| `capabilities({})` | `list_capabilities` | 页面 CapabilityRegistry 清单（`{ capabilities }`） |
| `callCapability({ name, input? })` | `call_capability` | 需确认能力在页面弹确认；取消 → `denied` |
| `eval({ code, timeoutMs? })` | `eval_page` | 页面确认后执行；JSON 结果 + 字符预算 + 审计（开关在页面助手标题栏 / 头像辅助图标） |

**门控**：`api.page` 与 apiHelp 的 `page.*` 只对页面助手会话暴露（`botOf(spec)` 按
`spec.id === PAGE_ASSISTANT_CHAT_ID` 传 `allowPage`）；其他 bot 的 `api.page` 是 `undefined`。
`page.eval` 的开关在页面助手标题栏「脚本」菜单项 / 收起的头像辅助图标（`assistantEval` 存 localStorage，
默认关；关了页面桥不报 `eval` 能力，服务端 `evalPage` 快速报「开关未开启」）。

## page.eval 的安全边界（为什么是 opt-in）

- **主世界无隔离**：`new AsyncFunction('console', code)` 能碰 `document` / `window` / `fetch` / 真实 RPC
  身份与数据；能绕过 CapabilityRegistry 的确认闸门与稳定锚校验。确认弹窗是闸门，不是沙箱。
- **四层闸门**：① 页面助手标题栏「脚本」开关 / 头像辅助图标（缺省关；页面自报 `eval` 能力）→
  ② 只给页面助手会话 → ③ 每次在页面内弹确认（非阻塞；取消 → `denied`；页面里展示代码预览，
  超过 4000 字只预览前段）→ ④ 审计：服务端 `log.info('page.eval 审计', …)` 记 ok / codeChars /
  durationMs / truncated / denied / timedOut / error。
- **预算**：脚本 ≤ 16000 字；总等待 / 执行缺省 15s、上限 60s（含页面确认时间，从收到命令计时；
  服务端等待 = 页面预算 + 1.5s，让页面侧自己判超时并回包）；结果 JSON ≤ 16000 字，超出回
  `{ truncated: true, preview, chars }` 不给 `value`；console 收进 `logs`（≤ 2000 字 / 单行 ≤ 400 字）。
- **已知边界**：同步死循环无法被中断（页面主线程没有 V8 interrupt；超时只对 await / 异步有效）；
  返回值必须 JSON 可序列化（函数 / symbol / BigInt 回错误）。

## 验证

- 单测：`pkgs.ts/app/diy2-runtime/tests/page-bridge.test.ts`（eval 命令参数 / 能力协商 / 回包归一）、
  `pkgs.ts/ui/agent-ui/tests/page-eval.test.ts`（确认 / 取消 / logs / 预算 / 错误 / 超时）、
  `apps/diy2/tests/page-api.test.ts`（RPC 接线 / 缺省关 / 会话门控 / apiHelp 过滤）。
- lab 实跑（`http://127.0.0.1:60380`，真浏览器经页面桥）：`snapshot` 拿到真实 a11y 大纲、
  `callCapability` 调 `diy2.where-am-i` 回真实 URL；`page.eval` 弹确认 → 点确认回 `{answer:42,title}`、
  点取消回 `denied` 且代码未执行、`await` 超时回 `timedOut`、20k 字结果截成 `preview` + `logs`；
  console 零错误；`page.eval 审计` 四行落 lab 日志。
