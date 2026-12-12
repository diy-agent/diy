# 受管服务自愈重起会留下失联孤儿（本机 8 天攒了 32 个，约 930MB）

> 草稿（2026-12-12）。来自真机排查：本机卡死 → 查出 28 个 `node -e setInterval(()=>{},1000)` 孤儿，
> cwd 全在 `/var/folders/.../T/diy2-svc-*`。下面是把根因钉到代码行后的修复待办。

## 现象

- 8 天里累积 28 个 `node -e setInterval(()=>{},1000)` 进程，PPID=1，每个约 29MB。
  全用同一份 `pkgs.ts/core/service` 起的（`detached: true` + `child.unref()` 的指纹）。
- 它们的 cwd 都在 `mkdtempSync(tmpdir(),'diy2-svc-')` 造出来的临时目录里 —— 即
  `apps/diy2/tests/services.test.ts` 的服务测试桩。**临时目录早已被 afterEach 的 `rmSync` 删掉，进程却还活着。**
- 同期 swap 打满 92%（7514/8192MB），macOS 持续换页 → 整机卡死。

## 复现（2026-12-12 实测）

```
$ vitest run tests/services.test.ts -t '起了一半卡住'
  ✓ 起了一半卡住（进程在、端口不听）超过宽限 → 当崩了处理
$ ps -Ao pid,ppid,args | grep '[s]etInterval'
93606  1  00:03  node -e setInterval(()=>{},1000)     # 用例**通过**也照样漏一个
```

每跑一次这个用例漏 1 个；8 天 28 个 ≈ 每天跑 3~4 次 `services.test.ts`。

## 根因：pid 记账被覆盖，旧进程从此失联

`apps/diy2/tests/services.test.ts:415` 这个用例造的是「进程在、端口不听」的桩：

1. `startService(deviceHome,'stuck',{waitMs:50})` → 起桩 A（detached、永不监听），**pid 文件写 A**
   （`pkgs.ts/core/service/src/index.ts:649`）。
2. `sup.tick()` 判 `starting` 超过 `2×startTimeoutMs`（这个用例只有 2ms）→ 当崩了 → 自愈。
3. 自愈调用 `startService(deviceHome, decl.name, { waitMs })`
   （`index.ts:934`）—— **没有传 `restart: true`**。
4. 于是 `index.ts:583` 的「重起先停旧的」分支不生效；端口又不通（A 不监听）→ 直接 spawn 桩 B，
   **pid 文件被 B 覆盖**（`index.ts:649`）。桩 A 的 pid 从此没有任何账可查。
5. `afterEach`（`tests/services.test.ts:57`）的清理读 pid 文件 = B → 杀 B → 删 pid 文件 → 写 `stopped`。
   **A 活着，且再也找不到。**

三点叠加才成灾：`detached + unref`（父进程死了也不带走，这是服务该有的行为）、
「记账只有一份 pid 文件」（覆盖即丢失）、清理失败被 `.catch(() => undefined)` 吞掉（漏了没人知道）。

## 这不是只影响测试的缺陷

同样的路径在任何「进程还在、但端口没起来」的受管服务上都会走一遍（`decl.port !== null` 的真机服务最常见：卡住的 venv、占着资源不监听的 python）：

- 自愈重起 → 起了第二个实例，第一个**永久失联**，继续吃内存，可能继续占资源；
- `diy2 service stop` 停不掉旧的（记账里只有新的）；
- 唯一的痕迹是 `ps` 里一个 PPID=1 的进程，人不会去看。

## 修复待办

### A. 产品层（`pkgs.ts/core/service`）

- [x] ✅ **A1 自愈重起前先收旧的**：`index.ts:934` 那次 `startService` 传 `restart: true`
      （或先显式 `stopService(force:true)`）。
      判据：新增用例——「桩不监听端口 + supervisor 自愈后，旧 pid 必须已死」，`killZero(旧pid) === false`。
- [x] ✅ **A2 不许静默覆盖活着的 pid**：`index.ts:649` 写 pid 前，若 pid 文件里已有 pid 且仍活着
      且 ≠ 新 pid，先杀旧的（或至少把它记进 record，让「旧进程未回收」可见）。
      判据：连起两次（第二次不经 restart）后 `ps` 里只剩一个。
- [x] ✅ **A3 `stopService` 别在「账丢了」时装干净**：`index.ts:700` 起，pid 为 null 且端口无主时
      现在直接写 `stopped` 返回成功。至少要留一条 `message` / 日志说「pid 记账缺失，可能有孤儿」
      （更好：把每次起的 pid 追加进 `pids/<name>.log`，停的时候能兜底扫）。
      判据：手工删掉 pid 文件后 `stopService` 的返回里带出这条提示。
- [x] ✅ **A4 supervisor 判失败时留痕**：`index.ts:917` 一带只在到上限时才写 `failed`；
      自愈重起这一步也该在 record 里留一句「旧实例 pid=X 已被覆盖」，否则事后无从追。

### B. 测试层（`apps/diy2/tests/services.test.ts`）

- [x] ✅ **B1 清理失败不许静默**：`tests/services.test.ts:57` 的
      `await fn().catch(() => undefined)` 改成至少 `console.error`（或收集后 `it` 失败）。
      今天正是这行让 28 次泄漏一个都没报出来。
- [x] ✅ **B2 桩要可兜底回收**：`services.test.ts:415` 的桩**不监听端口**，stopService 只剩 pid 文件一条路。
      改成：cleanup 里先 `stopService(force)`，再按 startService 返回的 `status.pid` 兜底
      `process.kill(-pid,'SIGKILL')`；或者干脆自己 `spawn` 这个桩、自己 kill（不走 supervisor 自愈路径）。
- [ ] ~~**B3 全局兜底**~~ —— **不做**（定于 2026-12-12）。理由：漏的唯一入口是「桩不监听端口 + 记账被覆盖」，
      A1/A2 封了记账覆盖、B2 按起过的 pid 兜底，已经闭环；再上一层「扫 deviceHome 里记录过的 pid」
      在并发跑多个 worktree 时反而容易误伤（pid 复用、别的实例的桩），风险 > 收益。
      真要再上保险，宁可写在 `c-os-diagnostics` 的排查清单里（C1），由人确认后再动手。

### C. 排查清单（`c-os-diagnostics` 技能）

- [ ] **C1** 补一节「服务测试桩泄漏」：判据 `ps -Ao pid,ppid,args | grep 'setInterval(()=>{},1000)'`
      + `lsof -p <pid> -a -d cwd` 看是不是 `diy2-svc-*`；整批 `kill -TERM`，临时目录一并 `rm -rf`。
      这次 28 个就是这样清的，清完进程 594→567、node 41→12、node RSS 1844→1130MB。

## 已修与验证（2026-12-12，commit `97ace3f3`）

产品层 `pkgs.ts/core/service/src/index.ts`：

- **A1** supervisor 自愈调 `startService` 带上 `restart: true` —— 显式「先收旧的」。
- **A2** `startService` 在真要 spawn 前，记账里还挂着活着的 pid 就先 `stopService(force)` 收走再起
  —— 即使调用方没传 restart，也不会再出现「两个实例、只记一个」。
- **A3** `stopService` 在 pid 记账缺失（且端口无主）时留 `NO_PID_NOTE` + `log.warn`，
  不再静默写 `stopped` 假装停干净。

测试层 `apps/diy2/tests/services.test.ts`：

- **B1** `afterEach` 不再 `.catch(() => undefined)` 吞掉清理失败，失败会 `console.error` 点名。
- **B2** `stuck` 用例的 cleanup 除了 `stopService` 再按起过的 pid 兜底 `process.kill(-pid)`。
- 新增回归用例「自愈重起必须把旧进程收走（没收走就是失联孤儿）」。

验证：

```
services.test.ts              30 passed（原 29 + 新 1）
反向验证（撤掉修复）          新用例 FAIL，5.7s poll 超时 —— 用例真抓得住这个 bug
service 包测试                2 passed
./sha.sh check all --changed  tsc / oxlint(0 warning 0 error) / 护栏 全绿
跑完机器上孤儿数              不增加；临时目录 0
```

- **A4** supervisor 自愈分支先 `readPid` 拿下旧实例 pid，写进事件的 `stalePid` 字段 +
  `log.info('自愈重起已收走旧实例')` —— 记账即将被覆盖，这是事后唯一追得到的线索。

仍未做：**B3**（已定不做，理由见上）、**C1**（`c-os-diagnostics` 技能补一节，属另一个仓）。

## 验收口径（做完 A1+A2+B1）

```
# 连跑三次，每次跑完都应该是 0
for i in 1 2 3; do
  vitest run tests/services.test.ts; echo "run$i 剩余桩: $(ps -Ao args | grep -c '[s]etInterval')"
done
```

外加：`ls -d $TMPDIR/diy2-svc-* | wc -l` 为 0。
