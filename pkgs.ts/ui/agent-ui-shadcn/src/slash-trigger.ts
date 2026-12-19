// slashTrigger.ts —— 输入框末尾正在敲的 `/…` 查询（斜杠命令补全用）。
//
// 从 Surface 抽出来的原因：边界规则要和服务端 `parseSkillCommand` 同一套，
// 中文查询（`/诊断`）、正文后触发、路径/URL 不误触发都得有单测钉住。

export interface SlashTrigger {
    /** 喂给 fuzzyMatch 的查询串：`/skill:diy-dev` → `skill diy dev`，`/诊断` → `诊断` */
    readonly query: string;
    /** 正在敲的整段 `/…` 长度（选中技能后要先把它从头删掉） */
    readonly tokenLength: number;
}

/**
 * 取文本末尾正在敲的 slash 命令查询：
 * · 行首（`/sk`）或正文后（`先写点字 /sk`、`中文/sk`）都算；
 * · 前面不能紧贴 `[A-Za-z0-9_/:.-]`（避免把 `foo/skill:x`、`https://` 当命令）；
 * · `/` 之后到末尾不能有空白（有空格说明在写正文，菜单收起）。
 */
export function slashTriggerOf(text: string): SlashTrigger | null {
    const matched = /(?:^|[^A-Za-z0-9_/:.-])(\/\S*)$/.exec(text);
    if (matched === null) return null;
    const token = matched[1] ?? '';
    return {
        query: token.slice(1).replace(/[/:]/g, ' ').trim(),
        tokenLength: token.length,
    };
}
