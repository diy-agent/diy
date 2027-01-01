#!/usr/bin/env node
// scripts/check-guards.mjs —— `./sha.sh check` 的顺序护栏**唯一清单**（Work #332 u1，2027-01-01）。
//
// 为什么要有它（真事故）：`check` 的护栏清单原来**手写在三处**——
//   · `sha.sh` 的 `_check_full_body`（check all / fast 两个集合）
//   · `scripts/changed-plan.mjs` 自己那份 `guards.push(…)`（给 `check --changed` 裁剪）
//   · `docs/standards/README.md` 的规范表（由 check-standards 反查）
// 三处各写各的 ⇒ 漂移：
//   · `check fast` 比 CI 的 `check all` 少跑 3 条慢护栏（迁移闸门 e2e / 构建告警 / 规范总表）；
//   · `--changed` 那份手写表**漏了 16 条**（check-docs / check-kb / ui-tokens / async-await …）——
//     改一篇 `docs/plans/*.md` 时 `--changed` 连 check-docs 都不跑 ⇒ 本地绿、CI 红，被打回一轮。
//
// 现在只有这**一份**：sha.sh 用 `--cmds` 取全量护栏命令；changed-plan 用 `GUARDS[i].match(ctx)`
// 决定「按改动裁剪时跑不跑」；check-standards 的 G5 反向核对也从这里取脚本清单。
//   · 判据原则：**默认跑**；要跳过必须给出 why（扫描根与改动集明确不相交）。
//   · 加新护栏 = 只在这个数组里加一条（+ 规范表里写一行，check-standards 会核对）。
//
// 用法：
//   node scripts/check-guards.mjs --cmds      # 全量 check 要跑的命令（一行一条；sha.sh 消费）
//   node scripts/check-guards.mjs --scripts   # 每条护栏引用的 scripts/… 路径（check-standards 消费）
//   node scripts/check-guards.mjs --self-test # 判据自检
import { fileURLToPath } from 'node:url';

/** 从命令里抠出的脚本路径（`node scripts/check-docs.mjs` → `scripts/check-docs.mjs`） */
export function scriptOf(cmd) {
    const m = /scripts\/[\w.-]+\.(?:mjs|mts|sh)/.exec(cmd);
    return m === null ? cmd : m[0];
}

const always = (why) => () => ({ run: true, why });

/**
 * 一条护栏：`id` 唯一、`cmd` 是 shell 命令（进并行池 eval）、`match(ctx)` 决定 --changed 时跑不跑。
 *
 * `match(ctx)` 的 ctx（由 changed-plan.mjs 组装）：
 *   files     改动的仓相对路径（已提交 + 暂存 + 未暂存 + 未跟踪）
 *   untracked 未跟踪文件集合（Set）
 *   deleted   被删文件（仓相对路径）
 *   head(f)   文件前 200 字符（判 shebang 用）
 *   addedMatches(paths, re)  改动里（新文件算全部）有没有命中 re 的新增行
 */
export const GUARDS = [
    {
        id: 'no-emit',
        cmd: 'bash scripts/check-no-emit.sh',
        // 产物护栏**不过滤**：它扫的是文件系统（误 emit 的 .js 常被 .gitignore 吞掉，
        // 按 git 改动集判会漏 —— 实测 --changed 绿、全量红）。它只要 0.13s，常驻便宜。
        match: always('扫文件系统里的包源码目录（0.13s；按改动集判会漏被 .gitignore 吞掉的误 emit）'),
    },
    {
        id: 'dist-fresh',
        cmd: 'node scripts/check-dist-fresh.mjs',
        // 全局判据（tsc -b --dry 读整张 project 图）：分不清「哪张图受影响」，默认跑（~1.5s）。
        match: always('全局判据（dist vs 源码，问 tsc --dry 整张图，~1.5s）—— 不按改动裁剪'),
    },
    {
        id: 'exec-bit',
        cmd: 'bash scripts/check-exec-bit.sh',
        // 判据按**内容**：索引里丢可执行位的是「首行 shebang 是 shell」的文件（不一定叫 .sh）
        match: (ctx) => {
            const touched = ctx.files.filter((f) => {
                if (f.endsWith('.sh')) return true;
                if (ctx.untracked.has(f)) return true; // 新增文件一律看一眼（新脚本最容易丢位）
                return ctx.head(f).startsWith('#!');
            });
            return touched.length > 0
                ? { run: true, why: `改动集里有 shell 脚本 / 新文件（${touched.slice(0, 3).join(', ')}）` }
                : { run: false, why: '没碰任何 shell 脚本（可执行位只在新增/改脚本时会丢）' };
        },
    },
    {
        id: 'git-state',
        cmd: 'bash scripts/check-git-state.sh',
        match: always('本机 git 状态（hooksPath 是否失效 + local main 漂移）；只告警不失败，便宜 · 常驻'),
    },
    {
        id: 'atomic-write',
        cmd: 'bash scripts/check-atomic-write.sh',
        // 扫描根 = pkgs.ts/core/facts/src（列的白名单文件「必须存在」也查删除）
        match: (ctx) => {
            const touched = ctx.files.filter((f) => f.startsWith('pkgs.ts/core/facts/src/'));
            return touched.length > 0 || ctx.deleted.length > 0
                ? {
                      run: true,
                      why: touched.length
                          ? `${touched.length} 个 facts 源文件改动`
                          : `有 ${ctx.deleted.length} 个文件被删（白名单里的文件必须存在）`,
                  }
                : { run: false, why: '没碰 facts 源文件、也没删文件' };
        },
    },
    {
        id: 'no-vi-mock',
        cmd: 'bash scripts/check-no-vi-mock.sh',
        // 扫全仓 *.test.ts（vi.mock 在 --no-isolate 下静默失效）
        match: (ctx) => {
            const testFiles = ctx.files.filter((f) => /\.test\.(ts|tsx)$/.test(f));
            return testFiles.length > 0
                ? { run: true, why: `${testFiles.length} 个测试文件改动` }
                : { run: false, why: '没碰测试文件' };
        },
    },
    {
        id: 'error-code',
        cmd: 'bash scripts/check-error-code.sh',
        // 扫描根 = apps/diy/server；只看**该扫描根下**新增的 `throw new`（删/改不会让基线变差）
        match: (ctx) => {
            const root = ctx.files.filter((f) => f.startsWith('apps/diy/server/'));
            const throwsNew = ctx.addedMatches(root, /\bthrow new\b/);
            return throwsNew
                ? { run: true, why: 'apps/diy/server 下有新增的 `throw new`' }
                : { run: false, why: 'apps/diy/server 下没有新增的 `throw new`（删/改不会让基线变差）' };
        },
    },
    {
        id: 'doc-status',
        cmd: 'node scripts/check-docs.mjs',
        // 2027-01-01 事故的形状：改了一篇 docs/plans 稿却「本地绿 CI 红」——它**常驻扫**（~0.1s），
        // 不按改动裁剪（扫描的是 docs/plans 整目录，本来就没有「哪条改动才受它管」）。
        match: always('扫 docs/plans/*.md（状态行 / 手抄数字棘轮，~0.1s）—— 常驻不裁剪（漏登记就本地绿 CI 红）'),
    },
    {
        id: 'kb-fresh',
        cmd: 'node scripts/check-kb.mjs',
        match: always('扫 .diy/knowledge（INDEX 对齐 / 出处悬空 / 旧命令词，~0.2s）—— 常驻不裁剪'),
    },
    {
        id: 'pkg-visibility',
        cmd: 'node scripts/check-pkg-visibility.mjs',
        match: (ctx) => {
            const touched = ctx.files.filter((f) => f.endsWith('package.json'));
            return touched.length > 0
                ? { run: true, why: `${touched.length} 个 package.json 改动` }
                : { run: false, why: '没改 package.json' };
        },
    },
    {
        id: 'pkg-imports',
        cmd: 'node scripts/check-pkg-imports.mjs',
        match: (ctx) => {
            const touched = ctx.files.filter((f) => f.startsWith('pkgs.ts/') || f.endsWith('package.json'));
            return touched.length > 0
                ? { run: true, why: `${touched.length} 个 pkgs.ts / package.json 文件改动（依赖声明 ⊆ 实际 import）` }
                : { run: false, why: '没碰 pkgs.ts / package.json' };
        },
    },
    {
        id: 'barrel-closure',
        cmd: 'node scripts/check-barrel-closure.mjs',
        match: (ctx) => {
            const touched = ctx.files.filter((f) => f.startsWith('pkgs.ts/'));
            return touched.length > 0
                ? { run: true, why: `${touched.length} 个 pkgs.ts 文件改动（barrel 值闭包）` }
                : { run: false, why: '没碰 pkgs.ts' };
        },
    },
    {
        id: 'no-foreign-link',
        cmd: 'node scripts/check-sync.mjs --links-only',
        match: always('node_modules 里的软链目标（只能指向本仓自己）—— 扫文件系统，常驻（~0.1s）'),
    },
    {
        id: 'migration-checksums',
        cmd: 'node scripts/check-migration-checksums.mjs',
        match: (ctx) => {
            const touched = ctx.files.filter((f) => f.startsWith('pkgs.ts/core/migration/src/'));
            const deleted = ctx.deleted.some((f) => f.startsWith('pkgs.ts/core/migration/src/'));
            return touched.length > 0 || deleted
                ? {
                      run: true,
                      why: touched.length > 0 ? `${touched.length} 个迁移文件改动（指纹表必须重新生成）` : '删了迁移文件',
                  }
                : { run: false, why: '没碰迁移文件（指纹表不会过期）' };
        },
    },
    {
        id: 'migration-order',
        cmd: 'node scripts/check-migration-order.mjs',
        match: (ctx) => {
            const touched = ctx.files.filter((f) => f.startsWith('pkgs.ts/core/migration/src/'));
            return touched.length > 0
                ? { run: true, why: `${touched.length} 个迁移文件改动（编号连续 / 追加顺序）` }
                : { run: false, why: '没碰迁移文件（编号 / 顺序不会变）' };
        },
    },
    {
        id: 'migration-rehearsal',
        cmd: 'node scripts/check-migration-rehearsal.mjs',
        match: (ctx) => {
            const touched = ctx.files.filter(
                (f) =>
                    f.startsWith('pkgs.ts/core/migration/src/') ||
                    f.startsWith('pkgs.ts/agent/entity-runtime/src/db') ||
                    f.includes('verify-migration-prod'),
            );
            return touched.length > 0
                ? { run: true, why: `${touched.length} 个迁移面文件改动（要在 prod 副本上演练）` }
                : { run: false, why: '没碰迁移面（migration/src、entity-runtime db、verify-migration-prod）' };
        },
    },
    {
        id: 'sync-io',
        cmd: 'bash scripts/check-sync-io.sh',
        match: (ctx) => {
            const touched = ctx.files.filter((f) => f.startsWith('apps/diy/server/'));
            return touched.length > 0
                ? { run: true, why: `${touched.length} 个 apps/diy/server 文件改动` }
                : { run: false, why: '没碰 apps/diy/server' };
        },
    },
    {
        id: 'os-boundary',
        cmd: 'node scripts/check-os-boundary.mjs',
        match: (ctx) => codeTouched(ctx, 'pkgs.ts / apps 源码改动（平台事实只许住 @diy-agent/os）'),
    },
    {
        id: 'renderer-boundary',
        cmd: 'node scripts/check-renderer-boundary.mjs',
        match: (ctx) => codeTouched(ctx, 'pkgs.ts / apps 源码改动（renderer import 图里不许有 node/electron）'),
    },
    {
        id: 'ui-tokens',
        cmd: 'node scripts/check-ui-tokens.mjs',
        match: (ctx) => codeTouched(ctx, 'pkgs.ts / apps 源码改动（UI 任意值禁用）'),
    },
    {
        id: 'time-caliber',
        cmd: 'node scripts/check-time-caliber.mjs',
        match: (ctx) => codeTouched(ctx, 'pkgs.ts / apps 源码改动（记录类时间一律本地时区 + 偏移）'),
    },
    {
        id: 'default-params',
        cmd: 'node scripts/check-default-params.mjs',
        match: (ctx) => codeTouched(ctx, 'pkgs.ts / apps 源码改动（危险参数不得有默认）'),
    },
    {
        id: 'unit-boundary',
        cmd: 'node scripts/check-unit-boundary.mjs',
        // 映射真源在 docs/standards/package-units.md（脚本解析它）：划分表 / 基线改动也会改变判据
        match: (ctx) => {
            const touched = ctx.files.filter(
                (f) =>
                    ((f.startsWith('pkgs.ts/') || f.startsWith('apps/')) && !f.endsWith('.md')) ||
                    f === 'docs/standards/package-units.md' ||
                    f === 'scripts/unit-boundary-baseline.txt' ||
                    f === 'package.json',
            );
            return touched.length > 0
                ? { run: true, why: `${touched.length} 个包群边界相关文件改动（跨群 import 只能指对方公共入口）` }
                : { run: false, why: '没碰 pkgs.ts / apps 源码、包群划分表与基线（跨群 import 不会变）' };
        },
    },
    {
        id: 'await-required',
        cmd: 'node scripts/check-async-await.mjs',
        match: (ctx) => codeTouched(ctx, 'pkgs.ts / apps 源码改动（异步必须 await）'),
    },
    {
        id: 'build-config-generated',
        cmd: 'node scripts/gen-tsconfig-build-all.mjs --check',
        // 生成物漂移：包 tsconfig.build.json（进 git）+ build/tsconfig.build-all.json。
        // 注意 sha.sh 在「build/ 不存在（新 worktree / clean）」时会先 build-pkgs（会重写生成物）
        // 再进并行池 —— 那种情况下这条自然通过；已有 build/ 时不重写，手改照红。
        match: always('生成物漂移（包 tsconfig.build.json / build/tsconfig-build-all.json）—— 常驻（~0.3s）'),
    },
    {
        id: 'standards-index',
        cmd: 'node scripts/check-standards.mjs',
        match: always('规范索引自洽（docs/standards/README.md 表 / 正文锚点 / 检查脚本三者对齐）—— 常驻（~0.1s）'),
    },
    {
        id: 'migration-gate',
        cmd: 'node scripts/check-migration-gate.mjs',
        match: (ctx) => {
            const touched = ctx.files.filter(
                (f) =>
                    f.startsWith('apps/diy/server/') ||
                    f.startsWith('apps/diy/src/workbench/MigrationScreen') ||
                    f.startsWith('pkgs.ts/core/migration/') ||
                    f.startsWith('pkgs.ts/agent/entity-runtime/src/db') ||
                    f.startsWith('pkgs.ts/agent/entity-runtime/src/verify-migrations') ||
                    f.startsWith('scripts/check-migration-gate'),
            );
            return touched.length > 0
                ? { run: true, why: `${touched.length} 个闸门 / 迁移相关文件改动（产物态 e2e 要跑；未构建时脚本自己跳过）` }
                : { run: false, why: '没碰闸门 / 迁移相关文件（产物态 e2e 的判据不会变）' };
        },
    },
    {
        id: 'build-warnings',
        cmd: 'node scripts/check-build-warnings.mjs',
        match: (ctx) => codeTouched(ctx, 'apps/diy / pkgs.ts 源码改动（build 告警）；输入没变时脚本自己有指纹缓存'),
    },
    {
        id: 'spec-index',
        cmd: 'npx tsx scripts/check-specs.mts',
        match: (ctx) => {
            const touched = ctx.files.filter((f) => /(^|\/)AGENTS\.md$/.test(f) || f === 'scripts/specs-unindexed.txt');
            return touched.length > 0 || ctx.deleted.length > 0
                ? {
                      run: true,
                      why: touched.length > 0 ? `${touched.length} 个 AGENTS.md / 基线文件改动` : '有文件被删（总表的指针可能悬空）',
                  }
                : { run: false, why: '没碰任何 AGENTS.md、也没删文件（它是按链扫的）' };
        },
    },
];

/** 「碰了代码」= pkgs.ts / apps 下非 .md 文件（lint/类型/护栏扫的是这些）；纯文档改动跳过逐源码扫描的护栏 */
function codeTouched(ctx, label) {
    const touched = ctx.files.filter(
        (f) => (f.startsWith('pkgs.ts/') || f.startsWith('apps/')) && !f.endsWith('.md'),
    );
    return touched.length > 0
        ? { run: true, why: `${touched.length} 个 ${label}` }
        : { run: false, why: '没碰 pkgs.ts / apps 源码（纯文档 / 纯数据改动）' };
}

/** 每条护栏的命令（全量 check 的护栏集合；顺序 = 跑的顺序） */
export function allGuardCmds() {
    return GUARDS.map((guard) => guard.cmd);
}

export function allGuardScripts() {
    return [...new Set(GUARDS.map((guard) => scriptOf(guard.cmd)))].sort();
}

function selfTest() {
    let bad = 0;
    const ids = new Set();
    for (const guard of GUARDS) {
        if (ids.has(guard.id)) {
            console.error(`✗ 重复的护栏 id：${guard.id}`);
            bad += 1;
        }
        ids.add(guard.id);
        if (!/scripts\/[\w.-]+\.(?:mjs|mts|sh)/.test(guard.cmd)) {
            console.error(`✗ ${guard.id} 的命令里没有 scripts/… 路径：${guard.cmd}`);
            bad += 1;
        }
        if (typeof guard.match !== 'function') {
            console.error(`✗ ${guard.id} 缺 match(ctx)`);
            bad += 1;
        }
    }
    // 反向：match 必须给 why（跳过必须说清为什么），且纯文档改动不能把 check-docs 裁掉
    const docsCtx = {
        files: ['docs/plans/2027-01-01-demo.md'],
        untracked: new Set(),
        deleted: [],
        head: () => '',
        addedMatches: () => false,
    };
    const docsGuard = GUARDS.find((g) => g.id === 'doc-status');
    const docResult = docsGuard?.match(docsCtx);
    if (docResult?.run !== true) {
        console.error('✗ 只改 docs/plans 时必须跑 check-docs（--changed 不许把它裁掉）');
        bad += 1;
    }
    for (const guard of GUARDS) {
        const result = guard.match(docsCtx);
        if (typeof result?.run !== 'boolean' || typeof result?.why !== 'string' || result.why === '') {
            console.error(`✗ ${guard.id} 的 match 没返回 {run, why}`);
            bad += 1;
        }
    }
    console.log(bad === 0 ? `✓ 自检通过（${GUARDS.length} 条护栏）` : `✗ 自检失败 ${bad} 处`);
    process.exitCode = bad === 0 ? 0 : 1;
}

// 直接运行才走 CLI（被 changed-plan / check-standards import 时只取清单）
if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
    const argv = process.argv.slice(2);
    if (argv.includes('--self-test')) {
        selfTest();
    } else if (argv.includes('--cmds')) {
        process.stdout.write(`${allGuardCmds().join('\n')}\n`);
    } else if (argv.includes('--scripts')) {
        process.stdout.write(`${allGuardScripts().join('\n')}\n`);
    } else {
        console.error('用法：node scripts/check-guards.mjs --cmds | --scripts | --self-test');
        process.exitCode = 2;
    }
}
