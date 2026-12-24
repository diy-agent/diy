# changesets（版本管理）

纳入的包：`scripts/publish-targets.mjs` 的 43 个库 + `PUBLISH_APPS` 的两个 app（`@diy-agent/app-diy2`、`@diy-agent/diy`）。
其余 workspace 包在 `config.json` 的 `ignore` 里（不发布，不参与版本）。

## 平时：PR 里带一个 changeset

改了要发布的包 → 在 PR 里塞一个 changeset（`.changeset/<任意名字>.md`）：

```bash
npx changeset                      # 交互：选包 → patch/minor/major → 一句话
npx changeset --empty              # 空 changeset（只是占位 / 不想写文案）
```

或者手写：

```md
---
"@diy-agent/rpc": patch
---

一句话说清改了什么（会进 CHANGELOG）
```

## 合并后：出 Version Packages PR（本地手跑）

```bash
./sha.sh release version     # = npx changeset version + 把 lock 的 workspace 版本对齐 + 重写 sync 印记
```

- 它消费 `.changeset/*.md` → 改各包 `package.json` 的 `version`、写/追加各包 `CHANGELOG.md`
  （changesets 只改 package.json + CHANGELOG，**不碰 lock**；`release version` 顺带把 `package-lock.json` / `bun.lock` 的 workspace 版本对齐）
- 把结果提交开 PR（标题 `chore: version packages`）→ 合并
- 单独补 lock：`./sha.sh release sync-lock`

## 发布（本地手跑）

```bash
./sha.sh publish                 # 库包（publish-targets）
./sha.sh publish app --app diy   # app（diy2 / diy）
```

- 预发布版本（含 `-`）**缺省发 `next`**（不占 `latest`）；正式版本不动 dist-tag（= `latest`）
- 发布成功后自动打 git tag `<包名>@<版本>`（changesets 风格，如 `@diy-agent/rpc@0.2.2`）并 best-effort 推送；
  已存在就跳过（重跑幂等）；`--dry-run` 不打 tag、canary 不发 tag

## 预发布 next（changesets pre 模式）

```bash
npx changeset pre enter next     # 进入预发布模式（写 .changeset/pre.json）
# … 写 changeset … → ./sha.sh release version → 版本号变 x.y.z-next.N
./sha.sh publish                 # 自动 --tag next
npx changeset pre exit           # 退出预发布模式
```

## 配置（config.json）

- `privatePackages.version: true`：本仓包仓内都带 `private: true` 护栏（发布时剥离），要它才能被 version
- `privatePackages.tag: false`：tag 由 publish 脚本打（`<包名>@<版本>`），不用 changesets 的
- `updateInternalDependencies: "patch"`、`access: "public"`、`baseBranch: "main"`、`commit: false`
