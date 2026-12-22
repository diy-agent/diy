// @diy-agent/chat-core/src/bash-head.ts — 拆「YAML 头 + 正文」（纯函数，无 IO）
//
// 与 `@diy-agent/tools/src/shell/result.ts::renderBashHead` 对称：那边写、这边读。
// 为什么 UI 要拆：头里的事实（执行时长 / 退出码 / 异常位）不该在正文块里再占几行，
// 而是变成卡片上的一行 chips（2026-12-12 用户：「这些…剩下的在 bash 卡上体现」）。
// 字段口径 2026-12-22：ok / exit_code / duration_ms / truncated 常驻，
// timed_out / killed / signal 只在 true / 有值时出现（cwd 已删）。

/** 头里的字段（字符串原样；数值调用方自己转）+ 头之后的正文 */
export interface BashHeadView {
    fields: Record<string, string>;
    /** 头之后的正文字（逐字，没动过） */
    body: string;
}

/**
 * YAML 标量 → 字符串：`renderBashHead` 对含空格 / 引号的值写成 JSON 引号形式
 * （如 `signal: "SIG KILL"`），卡片上不该带着那对引号。
 */
function unquoteYaml(v: string): string {
    if (v.length < 2 || !v.startsWith('"') || !v.endsWith('"')) return v;
    try {
        const parsed: unknown = JSON.parse(v);
        return typeof parsed === 'string' ? parsed : v;
    } catch {
        return v;
    }
}

/**
 * 解析 bash 结果文本；不像「YAML 头 + 正文」就返回 `undefined`（调用方退回整段显示）。
 *
 * 只认 `---\n…\n---\n` 这个形状 —— 正好是 `renderBashHead` 的输出，别对任意文本瞎猜。
 */
export function parseBashHead(text: string): BashHeadView | undefined {
    if (!text.startsWith('---\n')) return undefined;
    const end = text.indexOf('\n---\n', 4);
    if (end < 0) return undefined;
    const fields: Record<string, string> = {};
    for (const line of text.slice(4, end).split('\n')) {
        const m = /^([a-z_]+):\s?(.*)$/.exec(line);
        if (m !== null) fields[m[1]] = unquoteYaml(m[2]);
    }
    return { fields, body: text.slice(end + 5) };
}

/** 事实行用的短文案（`2.9s` / `125 B` / `1.2 MB`）；量不出来就不给 */
export function factOf(fields: Record<string, string>, key: string): string | undefined {
    const v = fields[key];
    return v === undefined || v === '' ? undefined : v;
}

/** 毫秒 → 人看的耗时（`0.9s` / `2m 3s`） */
export function fmtDuration(ms: number): string {
    if (ms < 1000) return `${String(ms)}ms`;
    if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
    const s = Math.round(ms / 1000);
    return `${String(Math.floor(s / 60))}m ${String(s % 60)}s`;
}

/** 字节 → 人看的体积（与 tools 的 fmtBytes 同口径） */
export function fmtBytes(n: number): string {
    if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
    if (n >= 1024) return `${String(Math.round(n / 1024))} KB`;
    return `${String(n)} B`;
}
