// shared.ts —— 两个表面共用的**纯映射**：时间线 parts → 渲染块 / 工具行目标。
//
// 为什么从 `astryx/mapping.ts` 抽到这里：这些规则与框架无关，而两面各自实现过一份，
// 其中 shadcn 那份是简化版（不取首段命令、不取文件名，直接 JSON.stringify 截断）——
// 同一条时间线在两个界面显示不同的工具行，会被当成数据问题去查后端。
// 抽出来后两面行为由同一份代码 + 同一组测试保证。

import type { ErrorFacts, TimelinePart } from '@diy-agent/chat-core';

/** target 太长会把工具行撑成一条横线（一长串 bash 命令），所以压成单行并截断 */
const TOOL_TARGET_LIMIT = 60;

/** read/write/edit 的 path 只取文件名：绝对路径截断后既认不出是哪个文件，又占满一整行 */
function fileNameOf(path: string): string {
    const trimmed = path.replace(/\/+$/, '');
    const base = trimmed.slice(trimmed.lastIndexOf('/') + 1);
    return base === '' ? trimmed : base;
}

/** bash 只取首段命令：`a && b && c` 里后面几段对「在干什么」没帮助 */
function shellHeadOf(command: string): string {
    const [head = command] = command
        .replace(/\s+/g, ' ')
        .trim()
        .split(/\s*(?:&&|\|\||;)\s*/);
    return head;
}

function rawTargetOf(args: unknown): string | undefined {
    if (args === undefined || args === null) return undefined;
    if (typeof args === 'string') return args;
    if (typeof args === 'object') {
        const record = args as Record<string, unknown>;
        for (const key of ['command', 'path', 'question', 'url']) {
            const value = record[key];
            if (typeof value === 'string' && value !== '') return value;
        }
    }
    try {
        return JSON.stringify(args);
    } catch {
        return undefined;
    }
}

/** 工具行的 target（只看参数）：命令取首段、路径取文件名、其余退化成单行 JSON，统一 60 字符截断 */
export function toolTargetFromArgs(args: unknown): string | undefined {
    const record = typeof args === 'object' && args !== null ? (args as Record<string, unknown>) : undefined;
    const command = record?.['command'];
    const path = record?.['path'];
    const raw =
        typeof command === 'string'
            ? shellHeadOf(command)
            : typeof path === 'string'
              ? fileNameOf(path)
              : rawTargetOf(args);
    if (raw === undefined) return undefined;
    const oneLine = raw.replace(/\s+/g, ' ').trim();
    if (oneLine === '') return undefined;
    return oneLine.length <= TOOL_TARGET_LIMIT ? oneLine : `${oneLine.slice(0, TOOL_TARGET_LIMIT - 1)}…`;
}

/** 工具行的 `description`（工具自己声明「这一下在干什么」，见 #948） */
export function intentFromArgs(args: unknown): string | undefined {
    if (args === null || typeof args !== 'object') return undefined;
    const value = (args as Record<string, unknown>)['description'];
    return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

/** 工具行的 target：命令取首段、路径取文件名、其余退化成单行 JSON，统一 60 字符截断 */
export function toolTargetOf(tool: TimelinePart & { kind: 'tool' }): string | undefined {
    return toolTargetFromArgs(tool.args);
}

/** 一段正文 / 一组工具 / 一个提问 / 一张压缩结论卡 / 一次失败：气泡内部按「连续同类」压成的块 */
export type Run =
    | { kind: 'text'; text: string }
    /** 模型这一段在想什么（折叠块「想了想…」，默认收起） */
    | { kind: 'reasoning'; text: string; chars: number; truncated?: boolean; botId?: string; turn?: number }
    | { kind: 'tool'; tools: (TimelinePart & { kind: 'tool' })[] }
    | { kind: 'ask'; part: TimelinePart & { kind: 'ask' } }
    | { kind: 'compact'; part: TimelinePart & { kind: 'compact' } }
    | { kind: 'error'; message: string; facts?: ErrorFacts };

/**
 * 把 parts 压成连续同类块：文本一段、工具一组，保持原有先后。
 *
 * 两个不合并是**有意的**，它们有各自的理由：
 *   · `error` 自成一个块 —— 失败必须停在时间上真正发生的位置。并进相邻文本的话，
 *     「说一段 → 失败 → 再说一段」会渲染成一段连续的话，错误被排版吃掉。
 *   · `ask` 自成一个块 —— 它是需要用户动手的卡片，不能跟文本混在一个 Markdown 里。
 *
 * 放在纯函数里（而不是组件里）是因为「错误不会被排版吃掉」只能靠测试守。
 */
export function runsOf(parts: readonly TimelinePart[]): Run[] {
    const runs: Run[] = [];
    for (const part of parts) {
        const last = runs.at(-1);
        if (part.kind === 'ask') {
            runs.push({ kind: 'ask', part });
            continue;
        }
        if (part.kind === 'compact') {
            runs.push({ kind: 'compact', part });
            continue;
        }
        if (part.kind === 'error') {
            runs.push({ kind: 'error', message: part.message, ...(part.facts === undefined ? {} : { facts: part.facts }) });
            continue;
        }
        if (part.kind === 'reasoning') {
            // 相邻的思考归一块（流式分多次到达、或同一步多段 reasoning）；字数取最后一次的全文值
            if (last?.kind === 'reasoning') {
                last.text += part.text;
                last.chars = Math.max(last.chars, part.chars);
                if (part.truncated === true) last.truncated = true;
                if (part.botId !== undefined) last.botId = part.botId;
                if (part.turn !== undefined) last.turn = part.turn;
            } else {
                runs.push({
                    kind: 'reasoning',
                    text: part.text,
                    chars: part.chars,
                    ...(part.truncated === true ? { truncated: true } : {}),
                    ...(part.botId === undefined ? {} : { botId: part.botId }),
                    ...(part.turn === undefined ? {} : { turn: part.turn }),
                });
            }
        } else if (part.kind === 'text') {
            if (last?.kind === 'text') last.text += `\n\n${part.text}`;
            else runs.push({ kind: 'text', text: part.text });
        } else if (last?.kind === 'tool') {
            last.tools.push(part);
        } else {
            runs.push({ kind: 'tool', tools: [part] });
        }
    }
    return runs;
}

/**
 * 一轮回复的展示块：把「过程」（中间叙述文本 + 全部工具调用）收进一个折叠组，
 * 只把**最后一段正文**（答复）露在外面。
 *
 * 为什么需要（2026-11-29）：一轮回复的 parts 是 text / tool **天然交替**（agent 边想边跑，
 * 「说一句 + 跑一个工具」反复），`runsOf` 只合并「连续同类」，于是被文本隔开的每个工具
 * 各自成单工具块、且文本又独立成段 —— 一个 20 步的轮次会渲染成 40 多块，视觉上极碎。
 * 官方 shadcn v4 的 chain-of-thought（`apps/v4/examples/aria/chain-of-thought-demo.tsx`）
 * 给出的正解就是：**把工具执行整段收进一个可折叠 Trace 组，答复正文独立显示**。
 *
 * diy2 与官方的差异：官方的「过程」是 `reasoning` 类型、和最终 `text` 类型本就分开；
 * diy2 的中间叙述与最终答复都是 `chat`（同一类型），无法在数据层区分。
 * 所以这里用一条**位置规则**（与 Cursor / Claude 的行为一致）：
 *   · 一段连续的 text/tool 里，含工具时 → 最后一段 text 作答复露出，其余（含所有 tool）进过程组；
 *   · 不含工具的纯文本段 → 不折叠，原样作为正文（普通对话不受影响）。
 *
 * `ask` / `error` 是硬边界：它们各自独立成块（提问卡要人点、失败要停在原位），
 * 且把过程段切断 —— 绝不折进过程组里（否则用户看不到提问 / 看不见哪一步失败了）。
 *
 * 压缩结论卡（`compact`）**不是**硬边界：它确实属于这个轮次的一步（2026-12-16 用户），
 * 跟 reasoning / tool 一样归进过程折叠组（组头标「压缩 N 次」，展开看卡）。
 */
export type DisplayBlock =
    | { kind: 'process'; runs: Run[] }
    | { kind: 'text'; text: string }
    | { kind: 'ask'; part: TimelinePart & { kind: 'ask' } }
    | { kind: 'error'; message: string; facts?: ErrorFacts };

/** 把一个 text/tool/compact 段切成「过程组 + 末尾答复」；既无工具也无压缩时整段原样露出 */
function blocksOfSegment(segment: readonly Run[]): DisplayBlock[] {
    const hasTool = segment.some((run) => run.kind === 'tool');
    // 压缩也是「过程里的一步」：没工具也要成组（轮首压缩 + 一句话答复的轮次得看得到压缩）
    const hasCompact = segment.some((run) => run.kind === 'compact');
    if (!hasTool && !hasCompact) {
        // 纯文本段：不折叠（普通对话保持原样，不因为这次改动被塞进折叠组）
        return segment.flatMap((run): DisplayBlock[] => (run.kind === 'text' ? [{ kind: 'text', text: run.text }] : []));
    }
    const last = segment.at(-1);
    // 以正文结尾：最后那段 text 是答复，露出；前面所有（text + tool + compact）进过程组
    if (last?.kind === 'text') {
        const process = segment.slice(0, -1);
        const blocks: DisplayBlock[] = [];
        if (process.length > 0) blocks.push({ kind: 'process', runs: [...process] });
        blocks.push({ kind: 'text', text: last.text });
        return blocks;
    }
    // 以工具/压缩结尾（没有收尾正文）：整段进过程组
    return [{ kind: 'process', runs: [...segment] }];
}

/** 一轮的 runs → 展示块（过程折叠组 / 答复正文 / 提问 / 失败） */
export function displayOf(runs: readonly Run[]): DisplayBlock[] {
    const blocks: DisplayBlock[] = [];
    let segment: Run[] = [];
    const flush = (): void => {
        if (segment.length === 0) return;
        blocks.push(...blocksOfSegment(segment));
        segment = [];
    };
    for (const run of runs) {
        if (run.kind === 'ask' || run.kind === 'error') {
            // ask / error 是硬边界：先把已累积的过程段收口，再让它自己独立成块
            flush();
            blocks.push(
                run.kind === 'ask'
                    ? { kind: 'ask', part: run.part }
                    : {
                          kind: 'error',
                          message: run.message,
                          ...(run.facts === undefined ? {} : { facts: run.facts }),
                      },
            );
            continue;
        }
        segment.push(run);
    }
    flush();
    return blocks;
}

/** 一条时间线条目里可复制的正文（消息级「复制」按钮用；工具/提问不掺进去） */
export function plainTextOf(parts: readonly TimelinePart[]): string {
    return parts
        .map((part) => (part.kind === 'text' ? part.text : ''))
        .filter((text) => text !== '')
        .join('\n\n');
}
