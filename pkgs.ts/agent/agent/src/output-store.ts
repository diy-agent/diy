// output-store.ts —— 工具输出**原文**落在库外（2026-11-28）。
//
// 起因：`diy.db` 243MB，其中 186MB 是 `entity_items`，而 `tool` 条目独占 144MB
// （5 条 ≥4MB 的输出吃掉了 60MB，最大单条 31MB）。这些东西**没有任何查询价值**：
// 界面上要的是「跑了什么、成没成、最后几行」，模型要的是「头尾 + 需要时自己 read 回取」。
//
// 两条判据（不要发明第三条）：
//   · `data.result` 有值    ⇒ 老数据 / 小输出，正文就在条目里；
//   · `data.output` 有值    ⇒ 正文在文件里（`ref` 相对数据根）。
//
// 落盘位置：`<数据根>/runs/tool/<YYYY-MM-DD>/<chatId>/<toolCallId>.txt`
//   · 按日分区 —— GC 天然是「删 N 天前的目录」，不用扫全库；
//   · 按房间分一层 —— 删房间时整目录带走（现在删房间，`toolout/` 里的文件没人清）。
//
// 写盘失败**不假装成功**：返回 undefined，调用方退回把截断版存进 `data.result`（不带 ref），
// 模型至少知道被裁了、这次取不回原文 —— 与 `tool-output.ts` 已有的失败处置一致。

import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import type { ToolOutputRef } from '@diy-agent/protocol';
import { TOOL_OUTPUT_OFFLOAD_BYTES } from '@diy-agent/migration';
import { logs, SeverityNumber } from '@opentelemetry/api-logs';

/** 日志句柄：业务包只碰 OTel 接口（装配层装了 provider 才落地：jsonl + 终端行 + OTLP） */
const outputLog = logs.getLogger('agent:output-store');

/** 超过这个字节数才外置 —— 阈值与存量迁移共用一个源（`@diy-agent/migration`） */
export const OUTPUT_OFFLOAD_BYTES = TOOL_OUTPUT_OFFLOAD_BYTES;

/**
 * 工具结果的**字符数**外置阈值 = history 回包的裁剪阈值（**同一个数字**，2026-11-30 同源）。
 *
 * 为什么必须同源：`chat.history` 会把所有超过 N 字的 `data.result` 裁成前 N 字
 * （`apps/diy/server/app.ts` 的 `trimToolResults`，为的是 28MB 回包）。两个数字原本
 * 各说各话 —— 裁剪阈值 120 字、外置阈值 64KB —— 于是**中间那一段（120 字 ~ 64KB）
 * 既没落盘、又会被裁掉**：全文只躺在 `entity_items` 里，没有任何入口能取回来
 * （账本 `tool-fulltext`：界面上只剩一句「历史里只带前 120 字」，点不出全文）。
 *
 * 判据：`chars > 这个数` ⇒ 正文外置（条目只留 ref + 头尾预览）。所以**被裁的一定有 ref**。
 */
export const TOOL_RESULT_OFFLOAD_CHARS = 120;

/** 预览每段最多这么多字符（防「一行 2MB」把 preview 自己变成大字段） */
const PREVIEW_MAX_CHARS = 8000;
const PREVIEW_LINES = 40;

/** 文件名里只留 `[A-Za-z0-9_.-]`（与 session-journal.ts / tool-output.ts 同一套规矩） */
export function safeName(value: string): string {
    return value.replace(/[^\w.-]+/g, '_');
}

/**
 * 工具输出原文的**相对数据根**路径（投影层与投递层共用这一个函数 —— 两边路径不一致
 * 就会把同一份原文写两遍，那正是这轮要消掉的问题）。
 */
export function toolOutputRelPath(chatId: string, at: number, toolCallId: string): string {
    return ['runs', 'tool', dayOf(at), safeName(chatId), `${safeName(toolCallId)}.txt`].join('/');
}

/** `<YYYY-MM-DD>`（**本地时区**：人看的日期，不是 UTC 分片） */
function dayOf(at: number): string {
    const d = new Date(at);
    const pad = (n: number): string => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** 数行数而不 split（30MB 文本 split 出 80 万个元素，纯浪费内存） */
function countLines(text: string): number {
    let lines = 1;
    for (let i = 0; i < text.length; i += 1) if (text.charCodeAt(i) === 10) lines += 1;
    return lines;
}

/** 头尾各 40 行；单行过长时整体截到 PREVIEW_MAX_CHARS */
function previewOf(text: string): { head: string; tail: string } {
    const clip = (s: string): string => (s.length > PREVIEW_MAX_CHARS ? `${s.slice(0, PREVIEW_MAX_CHARS)}…` : s);
    const lines = text.split('\n');
    if (lines.length <= PREVIEW_LINES * 2) {
        const whole = clip(text);
        return { head: whole, tail: '' };
    }
    return {
        head: clip(lines.slice(0, PREVIEW_LINES).join('\n')),
        tail: clip(lines.slice(-PREVIEW_LINES).join('\n')),
    };
}

/**
 * 数据根为 undefined（`:memory:` 库）⇒ 不外置，一切留在条目里。
 *
 * `minChars`：字符数阈值（默认 0 = 只看字节阈值，保持存量迁移 / 单测的旧行为）。
 * 真实落库的那条路（`chat.ts` 构造时）传 `TOOL_RESULT_OFFLOAD_CHARS`，与 history 裁剪同源。
 */
export function createOutputStore(options: { readonly dataRoot?: string; readonly minChars?: number }): {
    /**
     * 存一条工具输出：超阈值 → 写文件并返回 ref；没超 / 写失败 / 没有数据根 → undefined。
     * `chatId` / `at` 只影响放哪（分区与归属），不参与判据。
     */
    put(chatId: string, at: number, toolCallId: string, text: string): ToolOutputRef | undefined;
    /** ref → 绝对路径（读取端用；不校验是否越界 —— 调用方只该传自己存下来的 ref） */
    absolute(path: string): string | undefined;
    /**
     * 按 (chatId, toolCallId) 找已落盘的原文 ref（按日目录扫同名文件；命中缓存）。
     * 给轮内折叠填 `truncated.resume` 用（#334 u3）；找不到 = undefined。
     */
    refOf(chatId: string, toolCallId: string): string | undefined;
} {
    const root = options.dataRoot;
    const minChars = options.minChars ?? 0;
    const absolute = (ref: string): string | undefined => (root === undefined ? undefined : join(root, ref));
    const refCache = new Map<string, string>();
    const refOf = (chatId: string, toolCallId: string): string | undefined => {
        if (root === undefined) return undefined;
        const key = `${chatId}\u0000${toolCallId}`;
        const hit = refCache.get(key);
        if (hit !== undefined) return hit;
        const name = `${safeName(toolCallId)}.txt`;
        try {
            for (const day of readdirSync(join(root, 'runs', 'tool'))) {
                const candidate = ['runs', 'tool', day, safeName(chatId), name].join('/');
                if (existsSync(join(root, candidate))) {
                    refCache.set(key, candidate);
                    return candidate;
                }
            }
        } catch {
            /* 还没有 runs/tool 目录 → 找不到 */
        }
        return undefined;
    };

    return {
        absolute,
        refOf,
        put(chatId, at, toolCallId, text) {
            if (root === undefined) return undefined;
            const bytes = Buffer.byteLength(text, 'utf8');
            const overBytes = bytes > OUTPUT_OFFLOAD_BYTES;
            const overChars = minChars > 0 && text.length > minChars;
            if (!overBytes && !overChars) return undefined;

            const ref = toolOutputRelPath(chatId, at, toolCallId);
            const file = join(root, ref);
            try {
                mkdirSync(dirname(file), { recursive: true });
                writeFileSync(file, text, 'utf8');
            } catch (error) {
                outputLog.emit({
                    severityNumber: SeverityNumber.ERROR,
                    body: '工具输出写盘失败，正文留在条目里',
                    attributes: { file },
                    exception: error,
                });
                return undefined;
            }
            return {
                ref,
                bytes,
                lines: countLines(text),
                truncated: true,
                preview: previewOf(text),
            };
        },
    };
}

/**
 * 删房间时清掉它的外置正文：`runs/tool/<每个日期>/<chatId>/`。
 *
 * 为什么要逐日遍历：目录是按**日**分区的（GC 友好），房间名埋在第二层 ——
 * 直接删 `runs/tool/<chatId>` 路径根本不存在，会静默什么都不删（删房间看起来「成功」，
 * 但盘上的 30MB 正文留着，而且再也没有入口能发现它）。
 *
 * 失败只当旁路：删不掉目录不该让「删房间」这个用户动作整个失败。
 * 返回删掉的目录数（调试 / 单测看得见）。
 */
export function removeChatOutputs(dataRoot: string, chatId: string): number {
    const base = join(dataRoot, 'runs', 'tool');
    let days: string[];
    try {
        days = readdirSync(base);
    } catch {
        return 0; // 还没有任何外置产物
    }
    let removed = 0;
    for (const day of days) {
        const dir = join(base, day, safeName(chatId));
        if (!existsSync(dir)) continue;
        try {
            rmSync(dir, { recursive: true, force: true });
            removed += 1;
        } catch {
            /* 旁路：删不掉就算了，下次 GC 还会再试 */
        }
    }
    return removed;
}
