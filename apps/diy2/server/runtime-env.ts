// runtime-env.ts —— 入口往**下游包**交代运行时身份（一处写，两个入口共用）。
//
// 为什么需要这一层：diy2 的配置面是 argv（`--mode` / `--home`），而下游包（entity-runtime /
// facts / workbench）读的是**环境变量**。两个入口（`server/index.ts` 生产、`server/dev.ts` 开发）
// 各自抄一遍 `process.env[...] = ...`，漏一个就是一条静默的偏差 —— 本文件 2026-12-08 的由来：
// 两个入口都交代了 `DIY_HOME` 与 `DIY_MODEL_CONFIG`，却**没人交代 `DIY_ENV`**，
// 于是 `contentCapturePlanOf()`（`llm-content.ts`）把每个 lab 实例都当生产：
// 观测正文**缺省关**，而 u12 的要求是「dev 下不设任何变量就有正文」。
//
// 三条纪律：
//   1. **`=` 而不是 `??=`**（除 `DIY_HOME`）：外层 shell / agent 会话常漏出
//      `DIY_ENV=production` / `DIY_MODEL_CONFIG=~/.diy/model.yaml`，一旦被继承，
//      实例就「用自己的库、别人的配置」——数据根与模式都由本进程说话。
//   2. **`DIY_HOME` 用 `??=`**：调用方显式给的（如测试）优先；没给才用算出来的。
//   3. 只写这三个：多写一个就多一处「谁说了算」的冲突面。

import { homedir } from 'node:os';

/** 下游包认的三个信号（与 `Diy2Config` 的字段同源，但不是同一个东西） */
export interface RuntimeEnvDecl {
    /** 本进程的数据根（下游读 `DIY_HOME`） */
    readonly home: string;
    /** 本数据根的 model.yaml（下游读 `DIY_MODEL_CONFIG`） */
    readonly modelConfigPath: string;
    /** 运行环境（下游读 `DIY_ENV`：development / test / production） */
    readonly env: 'production' | 'development' | 'test';
}

/**
 * 把运行时身份写进出口的变量表。
 *
 * @param env 变量表（缺省 `process.env`；测试注入用）
 * @returns 实际生效的三元组（启动行里说一句人话时用）
 */
export function declareRuntimeEnv(
    decl: RuntimeEnvDecl,
    env: NodeJS.ProcessEnv = process.env,
): { home: string; modelConfigPath: string; env: string } {
    env['DIY_HOME'] ??= decl.home;
    env['DIY_MODEL_CONFIG'] = decl.modelConfigPath;
    // 模式必须由本进程说了算：继承来的 `DIY_ENV=production` 会让 lab 实例关掉 dev 专属能力
    // （观测正文只是其中一条），而它自己却以为在跑开发态 —— 这类偏差最难查。
    env['DIY_ENV'] = decl.env;
    return { home: env['DIY_HOME'] as string, modelConfigPath: decl.modelConfigPath, env: decl.env };
}

/** 供启动行展示：把数据根里的家目录换成 `~`（日志里不写死用户名，与观测脱敏同一口径） */
export function tildify(path: string, home: string = homedir()): string {
    return path === home || path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}
