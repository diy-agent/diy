# 默认参数治理规范（default-params）

> 主题：**凡是能写盘、能改状态、能连生产、能定身份、能定上限的参数，一律不得有默认，必须显式传**。
> 总纲见 [`README.md`](./README.md)。盘点明细见 [`../plans/2026-12-29-default-params-audit.md`](../plans/2026-12-29-default-params-audit.md)（Work #260 u1）。

## default-params：危险参数不得有默认（必须显式传）

**判据**：机器判四条（任一命中即违反）；存量按 `scripts/default-params-baseline.txt` 棘轮**只许减**，新代码没有存量可推。

| 规则 | 判什么 | 为什么危险 |
| --- | --- | --- |
| **R1 prod-home-default** | `prodHomeDir()` 引用（函数定义行除外）、`join(homedir(), '.diy')`、`process.env.HOME … '.diy'` | 漏传 `--home` 就静默落到生产数据根 |
| **R2 sensitive-default** | 敏感参数名的 `.default(…)`（`home` / `dryRun` / `closed` / `approvalMode` / `tools` / `keepTurns` / `backupBeforeMigrate` / `autoSettle` / `autoSettleHomeMigration` / `retention` / `dbPath` / `modelConfigPath` / `human` / `agentId` / `parentBotId`）；以及任何 `.default('production')` | 写副作用 / 状态变更 / 身份 / 工具面 / 运行环境有默认 = 漏传就放权或写生产 |
| **R3 library-env-read** | `pkgs.ts/` 生产源码里的 `process.env`（`apps/` 入口层除外） | 库内自读 env 兜底 = 第二套配置真源，入口注入的显式值被覆盖 |
| **R4 default-const** | 新增 `const DEFAULT_*` 常量（`pkgs.ts/ui/**` 纯展示目录除外） | 默认值藏进代码常量 = 不可见、不可配，启动行也无从核对 |

**绝对不得有默认（必须显式传，缺则报错）**：

- **数据根 / 存储路径 / 外部端点**：`--home`、`modelConfigPath`、`dbPath`（不得空串）、`devRoot/registryDir`、非本地 URL。
- **运行环境与身份**：`mode`（禁止缺省 `production`；`development` 是安全方向可留）、`human`、`agentId`、`parentBotId`、`source`。
- **写副作用 / 破坏性开关**：`dryRun`（禁止缺省 `false`：不传就真删 / 真改库）、`autoSettleHomeMigration`、`backupBeforeMigrate`、`retention`（自动清理须 opt-in）、`closed`（状态变更无默认）、`approvalMode`。
- **工具面与权限**：`tools`（缺省 `'shell'` 等于 fail-open 给 bash 执行面）、任何能执行代码的默认。
- **超时 / TTL 上限**：stall 三段、bash timeout、run_code timeout、lease TTL、MCP timeout —— 必须有配置面且启动行可观察，不能只藏在常量里。
- **模型选择**：`defaultModel` / `visionModel` 已正确地「不猜」（无默认），保持并推及所有模型字段。

**可留默认（白名单，但集中、单一来源、可观察）**：

- 纯内部调优：截断字节 / 行数、日志轮转、观测容量、进度阈值、重试退避、压缩裁剪参数、后台扫描间隔。
- 纯展示 / UI：空态文案、默认视图、列宽、布局（`pkgs.ts/ui/**` 整目录豁免 R4）。
- 只读查询 `limit` / 分页默认（`limit 20/50/200`、`lines 40`）与只读 `wait.timeoutMs`：必须在 schema `.describe()` 写清并集中到常量。
- 运维 override 环境变量（`DIY_LOG_LEVEL` / `DIY_TRACE_*` / `DIY_LLM_STALL_*` 等）：保留，但只能由入口一处读取并**显式注入**下游。
- 无害标识：如 `turnId ?? turn-<ts>` 这类自动生成名。

新增默认值必须属于上述白名单之一，并在命中行或上一行写 `// default-params-ok: <理由>`（理由须写明属于哪类白名单）；理由空着不算数。

**为什么**（2026-12-29 事故）：`resolveConfig` 的 `mode` 缺省 `production`，叠加 `resolveHome` 的生产缺省 `~/.diy` —— 测试 / 脚本只传 `overrides` 或漏传 `home` 时直接落到**生产数据根**，把生产 `model.yaml` 迁走。缺省值不是「方便」，而是把生产根设为默认目标。同类形状在全仓不是一处：配置解析 → CLI 隐式缺省 → RPC `.optional()` 服务端兜底 → 内核常量 → 环境变量兜底，任意一层缺省错，都会静默用错数据根 / 身份 / 超时 / 写副作用（全仓盘点见 `docs/plans/2026-12-29-default-params-audit.md`）。

**正例**：

```ts
// 数据根必传：缺则报错并给出可执行提示
const explicit = opts.explicit?.trim();
if (explicit === undefined || explicit === '') {
    throw new Error('非生产实例必须显式给数据根：--home <dir>', { cause: { code: 'config/home-required' } });
}

// 破坏性命令：默认只报告，写盘必须显式 --apply
const dryRun = input.apply !== true;

// 只读 limit 可留默认（写在 schema describe 里）
limit: z.number().int().default(20).describe('返回条数（缺省 20）'),

// 新增内部调优常量：标明白名单分类
// default-params-ok: 日志截断（纯内部调优）
const DEFAULT_MAX_CHARS = 4000;
```

**反例**：

```ts
if (opts.mode === 'production') return { home: prodHomeDir() }; // ✗ R1 漏传即生产根
const home = input.home ?? join(homedir(), '.diy');             // ✗ R1
closed: z.boolean().default(true),                              // ✗ R2 状态变更无默认
dryRun: z.boolean().default(false),                             // ✗ R2 不传即真删
mode: z.enum(ENV_VALUES).default('production'),                 // ✗ R2 漏传即生产
const x = process.env.DIY_HOME ?? defaultHome();                // ✗ R3 库内读 env 兜底
export const DEFAULT_STALL = { firstMs: 300_000 };              // ✗ R4 未标白名单分类
```

**怎么查**：`./sha.sh standards default-params`（`--list` 列全部命中、`--self-test` 判据正反例自检、`--by-file` 改完后刷新基线；已挂 `./sha.sh check all` 护栏区）。实现见 `scripts/check-default-params.mjs`；基线在 `scripts/default-params-baseline.txt`（按文件钉数、只许减，**不许往上调**）。review 自查动作：新增 / 修改参数、选项、超时、常量时逐条过一遍上表四类；命中白名单的确认已写 `// default-params-ok:` 理由且属白名单分类。
