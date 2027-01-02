// compact-settings.ts —— **压缩配置的唯一契约**（Work #334，2027-01-01 晨间共识）。
//
// 口径（用户 2027-01-01 拍板）：
//   · **删 `triggerTokens`**：轮首压缩与轮内护栏统一为 `ceilingRatio` + `foldToRatio` 一对比例；
//   · `ceilingRatio`（默认 0.90）= 总量到 W×0.90 才动手；
//   · `foldToRatio`（默认 0.16）= 一次折到 ≤ W×0.16；
//   · `foldHeadChars` / `foldTailChars`（默认 200）= 只折工具输出正文，留头尾各 200 字符；
//   · `minCollapsibleChars`（默认 2000）= 正文 ≥ 2000 字符才折；
//   · `toolOutputMaxBytes`（65536）/ `toolOutputMaxLines`（2000）/ `toolResultHardLimitBytes`（102400）
//     = 单条工具输出的上限 / 行数上限 / 单条 tool 结果硬顶（原 TOOL_OUTPUT_MAX_BYTES /
//     TOOL_OUTPUT_MAX_LINES / HARD_MAX_TOOL_RESULT_BYTES）；
//   · `strategy`：`fold`（找回记忆，缺省）｜ `recompute`（摘要，全重算压缩策略切换）；
//   · `keepTurns`：轮间压缩保留最近轮数（沿用旧 compact.json 的旋钮，默认 0）。
//   · 没写 / 非法 ⇒ 回缺省（**不抛**，压缩配置不该挡住启动）。
//
// 文件位置：`<home>/bot/compact/compact.yaml`（读盘 / js-yaml 解析在 diy-runtime 与 app 层，
// 本文件是纯函数，禁止 import node:*）。

/** 压缩策略切换：找回记忆（fold，缺省）｜ 摘要（recompute，全重算压缩，Work #334 u5） */
export type CompactStrategy = 'fold' | 'recompute';

export interface CompactSettings {
    strategy: CompactStrategy;
    keepTurns: number;
    ceilingRatio: number;
    foldToRatio: number;
    foldHeadChars: number;
    foldTailChars: number;
    minCollapsibleChars: number;
    toolOutputMaxBytes: number;
    toolOutputMaxLines: number;
    toolResultHardLimitBytes: number;
}

// default-params-ok: 压缩裁剪参数（纯内部调优；集中单一来源、可经 <home>/bot/compact/compact.yaml 覆盖）
export const DEFAULT_COMPACT_SETTINGS: CompactSettings = {
    strategy: 'fold',
    keepTurns: 0,
    ceilingRatio: 0.9,
    foldToRatio: 0.16,
    foldHeadChars: 200,
    foldTailChars: 200,
    minCollapsibleChars: 2000,
    toolOutputMaxBytes: 65536,
    toolOutputMaxLines: 2000,
    toolResultHardLimitBytes: 102400,
};

export interface CompactSettingsIssue {
    /** 出问题的键路径 */
    path: string;
    /** 人读说明（必带「已回落成什么」） */
    message: string;
}

function isFiniteNumber(v: unknown): v is number {
    return typeof v === 'number' && Number.isFinite(v);
}

/**
 * 宽松归一：非法 / 缺省的字段各自回落缺省值，并往 `issues` 里记一条（调用方可选择打日志）。
 * 比例一对（ceilingRatio / foldToRatio）作为一个整体校验：`0 < foldToRatio < ceilingRatio ≤ 1`，
 * 任一不合法 ⇒ 两者都回缺省（0.90 / 0.16）。
 */
export function normalizeCompactSettings(raw: unknown, issues?: CompactSettingsIssue[]): CompactSettings {
    const src: Record<string, unknown> =
        raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
    const out: CompactSettings = { ...DEFAULT_COMPACT_SETTINGS };
    const push = (path: string, message: string): void => {
        issues?.push({ path, message: `${path}：${message}` });
    };

    // 旧键：已删（拆成一对比例）—— 忽略并出声。
    if (src['triggerTokens'] !== undefined) {
        push('triggerTokens', '已删除（改 ceilingRatio / foldToRatio）→ 已忽略');
    }

    if (src['strategy'] !== undefined) {
        if (src['strategy'] === 'fold' || src['strategy'] === 'recompute') out.strategy = src['strategy'];
        else push('strategy', `取值非法（合法值：fold / recompute）→ 已回落 ${DEFAULT_COMPACT_SETTINGS.strategy}`);
    }

    if (src['keepTurns'] !== undefined) {
        const v = src['keepTurns'];
        if (isFiniteNumber(v) && v >= 0) out.keepTurns = Math.floor(v);
        else push('keepTurns', `要是非负整数 → 已回落 ${DEFAULT_COMPACT_SETTINGS.keepTurns}`);
    }

    // 比例一对：作为整体校验。
    const ceilingRaw = src['ceilingRatio'];
    const foldToRaw = src['foldToRatio'];
    let ceiling = DEFAULT_COMPACT_SETTINGS.ceilingRatio;
    let foldTo = DEFAULT_COMPACT_SETTINGS.foldToRatio;
    let ratioOk = true;
    if (ceilingRaw !== undefined) {
        if (isFiniteNumber(ceilingRaw) && ceilingRaw > 0 && ceilingRaw <= 1) ceiling = ceilingRaw;
        else ratioOk = false;
    }
    if (foldToRaw !== undefined) {
        if (isFiniteNumber(foldToRaw) && foldToRaw > 0) foldTo = foldToRaw;
        else ratioOk = false;
    }
    if (ratioOk && !(foldTo < ceiling)) ratioOk = false;
    if (ratioOk) {
        out.ceilingRatio = ceiling;
        out.foldToRatio = foldTo;
    } else {
        push(
            'foldToRatio',
            `比例不合法（要求 0 < foldToRatio < ceilingRatio ≤ 1）→ 已回落 ${DEFAULT_COMPACT_SETTINGS.ceilingRatio} / ${DEFAULT_COMPACT_SETTINGS.foldToRatio}`,
        );
    }

    const intField = (
        key: 'foldHeadChars' | 'foldTailChars' | 'minCollapsibleChars' | 'toolOutputMaxBytes' | 'toolOutputMaxLines' | 'toolResultHardLimitBytes',
        min: number,
    ): void => {
        const v = src[key];
        if (v === undefined) return;
        if (isFiniteNumber(v) && v >= min) out[key] = Math.floor(v);
        else push(key, `须为 ≥ ${min} 的数 → 已回落 ${DEFAULT_COMPACT_SETTINGS[key]}`);
    };
    intField('foldHeadChars', 0);
    intField('foldTailChars', 0);
    intField('minCollapsibleChars', 1);
    intField('toolOutputMaxBytes', 1);
    intField('toolOutputMaxLines', 1);
    intField('toolResultHardLimitBytes', 1);

    return out;
}

/**
 * 窗口 × 比例 ⇒ token 数（向下取整）。
 * 窗口未知 / ≤0 ⇒ **0**（不猜数：调用方约定 0 = 不触发）。
 */
export function ratioTokensOf(windowTokens: number, ratio: number): number {
    if (!(windowTokens > 0) || !(ratio > 0)) return 0;
    return Math.max(1, Math.floor(windowTokens * ratio));
}
