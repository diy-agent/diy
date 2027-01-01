# @diy-agent/watch

公共巡检引擎（`pkgs.ts/common/watch`，业务无关）。**不 import agent / protocol / work / app 任何包** —— 只依赖 node 与 common 同级。

## 形状

```ts
Finding = { key, kind, subject, severity, text, evidence?, suggestedAction? }

WatchRule<S> = { kind, check(snapshot: S, ctx: WatchRuleContext): readonly Finding[] }
// ctx = { now, watcher, everyMs, sinceLastScanMs }

createWatcher<S>({
  name, everyMs, now?, readSnapshot, rules,
  cooldownMs?, onFinding?, onResolved?, onError?, setTimer?, clearTimer?,
}) → { name, start, stop, scanOnce, status }
```

- **seen 去重**：同一 `key` 只在首见调 `onFinding(finding, { firstSeen: true, sinceMs: 0 })`；还在就更新 `lastSeenAt`，不重复刷屏。
- **冷却**：`cooldownMs > 0` 时同一 key 每隔 `cooldownMs` 再提醒（`firstSeen: false`, `sinceMs` = 距首见多久）；缺省 `0` = 不重发。
- **消解**：上一轮在、这一轮不再出现的 key → `onResolved(finding, { lastedMs })` 并摘掉（再出现算新事）。
- **手动**：`scanOnce()` 立刻扫一轮（串行排队，不与在跑的重叠）；`status()` 看 lastScanAt / tracked。

## 内置规则（业务无关）

- `clockGapRule({ thresholdMs?, severity? })`：扫描间隔 > `max(thresholdMs, everyMs*3)` → `clock-gap`（睡眠 / 时钟跳变）。

业务规则不在这里：agent 面在 `@diy-agent/agent-watch`、Work 面在 `@diy-agent/work`；装配在 `apps/diy/server/watch-wiring.ts`。
