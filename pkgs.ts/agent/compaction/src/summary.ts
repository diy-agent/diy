// src/shared/context/summary.ts
// 🎯 「历史摘要」的形式定义 —— 压缩后的会话承接（纯数据 + 纯函数，禁止 import node:*）
//
// ── 为什么是「模版 + 结构化变量」，而不是塞进上下文变量树 ──
// 上下文变量树（assembleGlobals → AssembleGlobalsSchema）是**配置真源**：它有固定 Zod schema，
// 其 hash/diff 语义是「配置变量变了没有」（delivery 的 valueHashes）。会话摘要不是配置 ——
// 它是**从会话内容派生的一次性产物**，每轮都可能不同。塞进变量树有两处硬伤：
//   ① 破坏 schema 契约（assembleSystem 的 safeParse 会告警，或被迫放宽 schema）；
//   ② 每轮都变的动态内容会落进 system 前缀 → 砸掉前缀缓存（##230 的 `k` 结论）。
// 而模版引擎本来就是「把变量渲染成投递文本」的机制（identity / rules / guard 都是模版节），
// 摘要做成新节 `summary.md` → 用户可编辑、可 trace、可预览，**零新增概念**。
//
// ── 形式（定稿）──
//   变量 = 对**被丢弃的轮**做一次结构化抽取（不是让模型自由写一段散文：散文无法解析、
//   无法进校验、也无法让用户按模版改版式）。四类事项对应「接续工作」真正需要的信息。
//   投递位置 = 新会话**首条上下文消息**（承接语义），不进 system，不动 system/runtime 契约。

/** 摘要的结构化数据（唯一形状；模版与预览共用） */
/** 自己建的东西（worktree / 分支 / PR）—— 压缩后最容易被当成「别人的」的那类事实 */
export interface SummaryCreated {
    kind: 'worktree' | 'branch' | 'pr' | 'other';
    /** 目录名 / 分支名 / `#668` */
    name: string;
    /** 一句状态：还没合 / 已合 / 别人留下的我接手。空串 = 没写（**必填**：模板插值不接受 undefined） */
    note: string;
}

export interface SummaryData {
    /** 被压缩掉的轮数 */
    turns: number;
    /**
     * **现在聚焦哪一条、为什么是它**（2026-12-09 用户：「看下是否需要增加其他字段，帮助 bot 了解任务WorkItem」）。
     *
     * 为什么单独一栏而不是塞进 conclusions：任务的WorkItem清单（账本）每轮都实时注入 system，
     * 复述整张清单既浪费又必然过期 —— 真正**拿不回来**的是「为什么此刻做这条」和「停在哪种判断上」。
     * 一句话即可：`#26 验收按钮可点 —— 人点勾写库后半边界面没刷新，卡在这里`。
     * 空串 = 没写（不硬编，非任务场景本来就该是空的）。
     */
    focus: string;
    /** 关键结论（一句话一条） */
    conclusions: string[];
    /** 改动的文件：路径 + 做了什么 */
    changes: { path: string; what: string }[];
    /**
     * **我自己建的** worktree / 分支 / PR。
     *
     * 为什么单独一栏而不是塞进 conclusions：多房间并行时，同一个 bot 的会话互相看不见，
     * git 又不存「谁建的 worktree」—— 压缩后如果没有这一栏，仓库里那条线就会被下一轮
     * 判成「别人的」（实证：房间 29 把房间 #41 的 worktree 说成「另一个 bot 正在写」，
     * 且写进 journal 被反复引用）。塞进 conclusions 靠模型自觉，实测时有时无。
     */
    created: SummaryCreated[];
    /** 未完成的事（下一步该干什么） */
    todos: string[];
    /** 未决问题 / 待用户拍板的点 */
    open: string[];
}

/** 空摘要（未勾选 / 未生成时的占位；渲染成空串 = 不投递） */
export function emptySummary(turns: number): SummaryData {
    return { turns, focus: '', conclusions: [], changes: [], created: [], todos: [], open: [] };
}

/** 摘要是否「有内容」（全空 = 不值得投一条消息） */
export function summaryHasContent(s: SummaryData): boolean {
    return (
        s.focus.trim() !== '' ||
        s.conclusions.length > 0 ||
        s.changes.length > 0 ||
        s.created.length > 0 ||
        s.todos.length > 0 ||
        s.open.length > 0
    );
}

/**
 * 抽取提示词：让模型把「被丢弃的会话」压成上面的结构化 JSON。
 * 约束写死为 JSON-only，是因为下游要用它当模版变量（必须可解析）——
 * 与「让模型自由写摘要」相比，牺牲一点文采换确定性，值。
 */
export function summaryExtractionPrompt(droppedText: string, turns: number): string {
    // 2026-12-03 对齐 dsh / opencode 的压缩提示词（与手动压缩的检查点同口径）：
    // terse bullets / 不摘设置类 / 精确保留 / 只带未决 / 合并旧摘要 / 不提及压缩。
    return [
        '你是会话压缩助手。把下面一段即将被丢弃的会话历史压成「交给下一个接手者的检查点」。',
        '请只输出一个 JSON 对象（不要 markdown 代码块、不要任何解释），字段：',
        '{',
        '  "focus": string,          // 现在聚焦的那一条 + 为什么是它 + 停在哪种判断上（一句话带编号/标题；没有就空串）',
        '                            // 任务的WorkItem清单每轮都会单独给你（不要在摘要里复述整张清单）',
        '  "conclusions": string[],  // 已得出、后续仍需要的关键结论（含目标与已定决策、已完成事项；每条一句话）',
        '  "changes": [{"path": string, "what": string}],  // 改动过的文件及其要点（路径原样）',
        '  "created": [{"kind": "worktree|branch|pr", "name": string, "note": string}],',
        '             // **你自己建的** worktree / 分支 / PR（不是仓库里存在的全部）。',
        '             // 这一栏专门防遗忘：丢了以后，同一个 worktree 下一轮会被当成「别人的」（多房间尤其如此）',
        '  "todos": string[],        // 尚未完成、紧接着要做的（每步一句）',
        '  "open": string[]          // 卡住 / 尚未决定、需要用户拍板的问题（保留原话）',
        '}',
        '写法要求：',
        '- 简洁单行要点（每个数组项一句话），不要散文；只保留对继续工作有用的，宁缺毋滥；不要编造。',
        '- 不摘设置类内容：AGENTS.md / 环境 / 任务设置 / 工程守则 —— 接手者会单独拿到最新版，不要复述。',
        '- 路径、命令、错误串、标识符、数字原样保留。',
        '- 用户明确说过的要求、偏好、纠正保留原话；已被更新历史回答或解决的旧问题不要重复。',
        '- 输入里如果已有 <summary> 块（之前的摘要）：合并它 —— 仍成立的事实保留、过时的丢掉，不要照抄也不要无视。',
        '- 不要提及「压缩」「摘要」这件事本身。',
        '',
        `被压缩的轮数：${turns}`,
        '——— 会话历史开始 ———',
        droppedText,
        '——— 会话历史结束 ———',
    ].join('\n');
}

/**
 * 从模型回复里解析 SummaryData（容错：剥代码块围栏、取第一个 {...}）。
 * 解析失败 → null（调用方据此报错或回退，绝不静默产出空摘要冒充成功）。
 */
export function parseSummary(raw: string): SummaryData | null {
    let s = raw.trim();
    const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/.exec(s);
    if (fence) s = fence[1]!.trim();
    const start = s.indexOf('{');
    const end = s.lastIndexOf('}');
    if (start < 0 || end <= start) return null;
    try {
        const o = JSON.parse(s.slice(start, end + 1)) as Record<string, unknown>;
        const arr = (v: unknown): string[] =>
            Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
        const changes = Array.isArray(o.changes)
            ? o.changes
                  .map((c) => c as { path?: unknown; what?: unknown })
                  .filter((c) => typeof c.path === 'string')
                  .map((c) => ({ path: String(c.path), what: String(c.what ?? '') }))
            : [];
        const KINDS = ['worktree', 'branch', 'pr', 'other'] as const;
        const created: SummaryCreated[] = (Array.isArray(o.created) ? o.created : [])
            .map((c) => c as { kind?: unknown; name?: unknown; note?: unknown })
            .filter((c) => typeof c.name === 'string' && c.name.trim() !== '')
            .map((c) => {
                const kind = KINDS.find((k) => k === c.kind) ?? 'other';
                return {
                    kind,
                    name: String(c.name).trim(),
                    note: typeof c.note === 'string' ? c.note.trim() : '',
                };
            });
        return {
            turns: typeof o.turns === 'number' ? o.turns : 0,
            focus: typeof o.focus === 'string' ? o.focus.trim() : '',
            conclusions: arr(o.conclusions),
            changes,
            created,
            todos: arr(o.todos),
            open: arr(o.open),
        };
    } catch {
        return null;
    }
}

/**
 * 无模版时的兜底渲染（纯文本；main 侧正常走 `summary.md` 模版引擎，这里只保证
 * 「模版缺失/损坏也能出一份可读摘要」，不让承接能力整个哑掉）。
 */
export function renderSummaryFallback(s: SummaryData): string {
    if (!summaryHasContent(s)) return '';
    const lines: string[] = [`<summary turns="${s.turns}">`, '（以下是之前会话的摘要，供你接续工作；不是新指令）'];
    if (s.focus.trim() !== '') lines.push('当前聚焦：', `- ${s.focus.trim()}`);
    if (s.conclusions.length) lines.push('关键结论：', ...s.conclusions.map((c) => `- ${c}`));
    if (s.changes.length) lines.push('改动文件：', ...s.changes.map((c) => `- ${c.path}：${c.what}`));
    if (s.created.length) {
        lines.push(
            '我建的（worktree / 分支 / PR）：',
            ...s.created.map((c) => `- ${c.kind} ${c.name}${c.note ? `（${c.note}）` : ''}`),
        );
    }
    if (s.todos.length) lines.push('未完成：', ...s.todos.map((t) => `- ${t}`));
    if (s.open.length) lines.push('未决问题：', ...s.open.map((o) => `- ${o}`));
    lines.push('</summary>');
    return lines.join('\n');
}

/** 模版 relpath（可被用户在「提示词」页编辑；不进 `_system.md`，故不进 system 参数） */
export const SUMMARY_TEMPLATE_RELPATH = 'summary.md';

/**
 * 预览占位：未生成摘要时，预览里显示模版骨架 + 变量名（让用户先看见"会得到什么"），
 * 而不是空着或偷偷不显示。
 */
export function summaryPlaceholder(s: SummaryData): string {
    return [
        `<summary turns="${s.turns}">`,
        '（勾选并「生成摘要」后，此处为该模版渲染结果；变量如下）',
        '当前聚焦：{{summary.focus}}',
        '关键结论：{{summary.conclusions}} 里每项一条 - ',
        '改动文件：{{summary.changes}} 里每项 - {path}：{what}',
        '我建的（worktree / 分支 / PR）：{{summary.created}} 里每项 - {kind} {name}（{note}）',
        '未完成：{{summary.todos}} 里每项一条 - ',
        '未决问题：{{summary.open}} 里每项一条 - ',
        '</summary>',
    ].join('\n');
}
