// shared.ts —— 两个表面共用的**纯映射**：时间线 parts → 渲染块 / 工具行目标。
//
// 为什么从 `astryx/mapping.ts` 抽到这里：这些规则与框架无关，而两面各自实现过一份，
// 其中 shadcn 那份是简化版（不取首段命令、不取文件名，直接 JSON.stringify 截断）——
// 同一条时间线在两个界面显示不同的工具行，会被当成数据问题去查后端。
// 抽出来后两面行为由同一份代码 + 同一组测试保证。

import type { ErrorFacts, TimelinePart } from '@diy-agent/chat-core';

/** 技能清单一行（宿主传入；legacy SkillRow 的结构子集）。批 19 / u63-c 搬 Composer 用。 */
export interface ChatSkill {
    name: string;
    desc: string;
    source?: string;
    path?: string;
}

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
            // 空文本（流式占位落成的空条目 / 纯空白）**不是一道输出**：留着会把相邻的过程组合成
            // 好几段「执行了 1 步 · 思考 1 段」（2026-12-18 用户实测：真实数据里有 text 长度 0 的
            // chat 条目）
            if (part.text.trim() === '') continue;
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
 * 一轮回复的展示块：**文本正文直接露出**，只有文本之间相邻的思考 / 工具 / 压缩收进过程组。
 *
 * 2026-12-18 用户（参照 dsh）：原来把整轮「中间叙述 + 全部工具」收进一个顶层折叠组
 * （摘要一行「执行了 N 步」），结果**第一层锁进就把 LLM 的重要文本藏在里面了**。
 * dsh 的结构是：没有这层总折叠，文本输出直接显示；与文本相邻的多个思考 / 工具事件
 * 折叠成一个组（展开看事件列表，再展开才到具体事件详情）。
 *
 * 规则：
 *   · `text` 永远直接成块露出（正文不再被折叠组吞掉）；
 *   · `reasoning` / `tool` / `compact` 连续相邻时归进同一个 `process` 组；
 *   · `ask` / `error` 是硬边界：各自独立成块（提问卡要人点、失败要停在原位），并把过程组切断。
 *
 * 压缩结论卡（`compact`）**不是**硬边界：它确实属于这个轮次的一步（2026-12-16 用户），
 * 跟 reasoning / tool 一样归进过程组（组头标「压缩 N 次」，展开看卡）。
 */
export type DisplayBlock =
    | { kind: 'process'; runs: Run[] }
    | { kind: 'text'; text: string }
    | { kind: 'ask'; part: TimelinePart & { kind: 'ask' } }
    | { kind: 'error'; message: string; facts?: ErrorFacts };

/** 一轮的 runs → 展示块（过程组 / 正文 / 提问 / 失败） */
export function displayOf(runs: readonly Run[]): DisplayBlock[] {
    const blocks: DisplayBlock[] = [];
    let process: Run[] = [];
    const flush = (): void => {
        if (process.length === 0) return;
        blocks.push({ kind: 'process', runs: [...process] });
        process = [];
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
        if (run.kind === 'text') {
            // 文本直接露出：不折进过程组（否则重要对话被第一层锁进藏住）；空白文本不切开过程组
            if (run.text.trim() === '') continue;
            flush();
            blocks.push({ kind: 'text', text: run.text });
            continue;
        }
        process.push(run);
    }
    flush();
    return blocks;
}

/**
 * 一条时间线条目里可复制的正文（消息级「复制」按钮 / 结论正文用；工具·提问不掺进去）。
 *
 * 空 / 只含空白的 text part 必须先滤掉：一轮里的工具调用每步都会落一条 `text: ''` 的 chat 条目
 * （实测一轮 52 条），不滤的话 `join('\n\n')` 会在正文前面拼出一百多个换行（2026-12-21 用户反馈：
 * 点开结论正文满屏空行、内容被挤到最下面）。
 */
export function plainTextOf(parts: readonly TimelinePart[]): string {
    return parts
        .map((part) => (part.kind === 'text' ? part.text.trim() : ''))
        .filter((text) => text !== '')
        .join('\n\n');
}
