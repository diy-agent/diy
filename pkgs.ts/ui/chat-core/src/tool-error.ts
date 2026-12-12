// @diy-agent/chat-core/src/tool-error.ts — 工具入参校验失败 → 人话（纯函数，无 IO）
//
// 2026-12-12 用户裁：cwd 收成必填之后，模型漏给 cwd 的调用会被 SDK 用 zod 拒掉，
// 错误原文是 `AI_InvalidToolInputError: Invalid input for tool bash: AI_TypeValidationError: …`
// 一坨英文 —— 界面上人看不懂。**只改显示层**：卡片上说清「哪个参数没给、这次调用没执行」，
// 原文仍收在折叠里给想深究的人。错误本身（tool.completed 的 error）一个字不动。

/** 卡片上的错误视图：短标签 + 人话一句 + 原文 */
export interface ToolErrorView {
    /** 卡片上的短标签（如「入参被拒」） */
    label: string;
    /** 人话一句：缺什么参数、这次调用怎么了 */
    summary: string;
    /** 原始报错（折叠里展示，不丢信息） */
    raw: string;
}

const INVALID_INPUT = /AI_InvalidToolInputError|AI_TypeValidationError|Type validation failed/;

interface Issue {
    path: string[];
    code: string;
    message: string;
}

/** 从错误原文里捞出 zod 的 issue 数组（`Error message: [ … ]`）；捞不到返回空 */
function parseIssues(raw: string): Issue[] {
    const start = raw.indexOf('Error message:');
    if (start < 0) return [];
    const open = raw.indexOf('[', start);
    const close = raw.lastIndexOf(']');
    if (open < 0 || close <= open) return [];
    let arr: unknown;
    try {
        arr = JSON.parse(raw.slice(open, close + 1));
    } catch {
        return [];
    }
    if (!Array.isArray(arr)) return [];
    return arr.flatMap((entry) => {
        if (entry === null || typeof entry !== 'object') return [];
        const e = entry as { path?: unknown; code?: unknown; message?: unknown };
        return [
            {
                path: Array.isArray(e.path) ? e.path.map(String) : [],
                code: typeof e.code === 'string' ? e.code : '',
                message: typeof e.message === 'string' ? e.message : '',
            },
        ];
    });
}

const code = (name: string) => `\`${name}\``;

/**
 * 把「入参没过校验」翻成人话；不是这类错误就返回 `undefined`（调用方退回原文）。
 *
 * 例子（真样本，2026-12-12 16:14:27）：
 *   `AI_InvalidToolInputError: Invalid input for tool bash: … path: ["cwd"] … received undefined`
 *   ⇒ 「模型没给必填参数 `cwd`，这次调用没有执行（模型通常会立刻补上重试）」
 */
export function humanizeToolError(message: string): ToolErrorView | undefined {
    if (!INVALID_INPUT.test(message)) return undefined;
    const tool = /Invalid input for tool ([A-Za-z0-9_.-]+)/.exec(message)?.[1];
    const issues = parseIssues(message);

    const missing = issues
        .filter((issue) => issue.code === 'invalid_type' && /received undefined/.test(issue.message))
        .map((issue) => issue.path.join('.') || '?');
    const wrongType = issues
        .filter((issue) => issue.code === 'invalid_type' && !/received undefined/.test(issue.message))
        .map((issue) => issue.path.join('.') || '?');
    const other = issues
        .filter((issue) => issue.code !== 'invalid_type')
        .map((issue) => issue.path.join('.') || issue.code || '?');

    const sentences: string[] = [];
    if (missing.length > 0) sentences.push(`模型没给必填参数 ${missing.map(code).join('、')}`);
    if (wrongType.length > 0) sentences.push(`参数 ${wrongType.map(code).join('、')} 的类型不对`);
    if (other.length > 0) sentences.push(`参数 ${other.map(code).join('、')} 不合规`);
    if (sentences.length === 0) {
        sentences.push(`${tool === undefined ? '工具' : `工具 \`${tool}\``} 的入参没过校验`);
    }

    return {
        label: '入参被拒',
        summary: `${sentences.join('；')} —— 这次调用没有执行（模型通常会立刻补上重试）。`,
        raw: message,
    };
}
