// traces-read.ts —— 观测数据的**读口**：一轮发了什么、某步原文、按房间找轮次、字节曲线。
//
// 为什么单独一层（u84）：这些问题的答案现在有三处入口 ——
//   · HTTP（`/api/traces/turn` / `content` / `recent`）给人打开的执行视图；
//   · CLI（`diy2 traces show|inspect`）给人和脚本；
//   · **code tool（`run_code`）里的 `api.traces.*`** 给别的 bot 做分析。
// 三处各写一套读法必然漂（真机踩过：UI 认 `role: system`，而 OpenAI 形状 system 在
// `messages[0]`，于是界面永远空着）。所以读**只在这里实现一次**，上面三处都调它。
//
// 边界：只读 `<home>/content`（正文仓）与 `<home>/log/trace`（span 骨架），不写任何东西。

import { localISOString } from '@diy-agent/time';

import { dayOfEntry, listSteps, readBlob, readManifest, type SegmentRef } from '@diy-agent/diy2-storage';
import { DEFAULT_FILES, DEFAULT_MAX_BYTES, recentSpansFromDisk } from './trace-disk';
import { readTurnContent, systemTextOf, type ContentReport } from './traces-content';

/** 一轮怎么定位：给 turnId 最直接；只有房间时按「最近一轮」找 */
export interface TurnQuery {
    readonly home: string;
    readonly turnId?: string;
    readonly chatId?: string;
    /** 只取这个房间**最近**的一轮（与 `chatId` 配合；缺省 true） */
    readonly latest?: boolean;
    /** 只取这一步的 system 全文（其余步只给 sha / 字节） */
    readonly seq?: number;
    /** 从第几步起（长轮次只看后半段） */
    readonly sinceSeq?: number;
    /** 最多几步（取**最后** N 步：人通常关心刚刚发生了什么） */
    readonly limit?: number;
}

/** 一次「按房间找轮次」的上限：再多也不是人一次看得完的 */
export const DEFAULT_TURNS = 5000;

export interface TurnRef {
    readonly turnId: string;
    readonly at: string;
}

/**
 * 这个房间最近的轮次（新→旧）。
 *
 * 数据来自 trace 骨架的 `diy2.room.id` + `diy2.turn.id`（正文仓的索引里**没有房间**，
 * 别在这儿假装有）。这也是「只有 chatId 时怎么找 turnId」的唯一低成本路子 ——
 * 不用翻会话库、不用先知道 turnId。
 */
export function turnsOfChat(home: string, chatId: string, limit: number): TurnRef[] {
    const { spans } = recentSpansFromDisk({ files: DEFAULT_FILES, maxBytes: DEFAULT_MAX_BYTES, home, chatId, limit });
    const latest = new Map<string, string>();
    for (const span of spans) {
        const turnId = span.attrs?.['diy2.turn.id'];
        if (typeof turnId !== 'string' || turnId === '') continue;
        const at = typeof span.at === 'string' ? span.at : '';
        const previous = latest.get(turnId);
        if (previous === undefined || Date.parse(at) > Date.parse(previous)) latest.set(turnId, at);
    }
    return [...latest.entries()]
        .map(([turnId, at]) => ({ turnId, at }))
        .sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
}

/**
 * 把 `turnId?` / `chatId?` 解析成确定的一轮。
 *
 * 解析不出时**给原因**（`note`），不返回空 id 让人去猜「是不是没请求过」——
 * 这是 #74 反复强调的一条：拿不到要说明为什么。
 */
export function resolveTurn(
    query: Pick<TurnQuery, 'home' | 'turnId' | 'chatId' | 'latest'>,
): { turnId: string; note?: undefined } | { turnId?: undefined; note: string } {
    const explicit = query.turnId?.trim();
    if (explicit !== undefined && explicit !== '') return { turnId: explicit };
    const chatId = query.chatId?.trim();
    if (chatId === undefined || chatId === '') {
        return { note: '要么给 turnId，要么给 chatId（两者都没有时无从定位一轮）' };
    }
    const turns = turnsOfChat(query.home, chatId, DEFAULT_TURNS);
    const first = turns[0];
    if (first === undefined) {
        return {
            note: `房间 ${chatId} 最近两天的 trace 里没有轮次（span 只留最近两天；更早的轮次请直接给 turnId）`,
        };
    }
    return { turnId: first.turnId };
}

/**
 * 一轮的正文骨架（= `/api/traces/turn` 的同一份实现）。
 *
 * 解析不出轮次时返回 `source: 'none'` + `note`，形状与「正文仓里没有这一轮」一致 ——
 * 调用方只需判 `source`，不用认识两种失败。
 */
export async function turnOf(query: TurnQuery): Promise<ContentReport> {
    const resolved = resolveTurn(query);
    if (resolved.turnId === undefined) return { turnId: '', source: 'none', note: resolved.note, steps: [] };
    const report = await readTurnContent({
        home: query.home,
        turnId: resolved.turnId,
        ...(query.seq === undefined ? {} : { seq: query.seq }),
    });
    let steps = report.steps;
    if (query.sinceSeq !== undefined) steps = steps.filter((step) => step.seq >= query.sinceSeq!);
    if (query.limit !== undefined) steps = steps.slice(-Math.max(1, query.limit));
    return steps === report.steps ? report : { ...report, steps };
}

/** 一步的原文（= `/api/traces/content` 的同一份实现；重组 body 而不是逐字节原件） */
export interface StepReport {
    readonly ok: boolean;
    readonly reason?: string;
    readonly at?: number;
    readonly seq?: number;
    readonly url?: string;
    readonly method?: string;
    readonly bytes?: number;
    readonly sha256?: string;
    readonly modelKey?: string | null;
    readonly reconstructed?: boolean;
    readonly missingCount?: number;
    readonly segments?: readonly { role: string; label: string | null; sha: string; bytes: number; missing: boolean }[];
    readonly body?: string;
}

export async function stepOf(opts: { home: string; turnId: string; seq: number }): Promise<StepReport> {
    const steps = await listSteps(opts.home, opts.turnId);
    const entry = steps.find((step) => step.seq === opts.seq);
    if (entry === undefined) {
        return {
            ok: false,
            reason: `内容仓里没有第 ${String(opts.seq)} 步${
                steps.length === 0 ? '（这一轮没有记录）' : `（这一轮共 ${String(steps.length)} 步）`
            }`,
        };
    }
    const manifest = await readManifest(opts.home, dayOfEntry(entry), entry);
    if (manifest === null) return { ok: false, reason: 'manifest 读不出来（文件被淘汰或损坏）' };

    const segments: { role: string; label: string | null; sha: string; bytes: number; missing: boolean }[] = [];
    const systemParts: string[] = [];
    const messages: unknown[] = [];
    let tools: unknown;
    let rawBody: string | undefined;
    for (const segment of manifest.segments) {
        const text = await readBlob(opts.home, segment.sha);
        segments.push({
            role: segment.role,
            label: segment.label ?? null,
            sha: segment.sha,
            bytes: segment.bytes,
            missing: text === null,
        });
        if (text === null) continue;
        if (segment.role === 'raw') rawBody = text;
        else if (segment.role === 'system') systemParts.push(text);
        // OpenAI 形状把 system 放在 `messages[0]`（role=system）：这一条也是「系统提示词」。
        // 只认 `role === 'system'` 的话，真机上永远找不到 system（2026-12-12 实测）。
        // 这一段 blob 是**整条 message 的 JSON**（`{"role":"system","content":…}`），
        // 要解一层取 content —— 直接推原文会让 `body.system` 变成双重编码的字符串
        // （2026-12-12 实测：`system` 字段里是一串带 `{"role":"system"` 前缀的转义文本）。
        else if (segment.role === 'message' && segment.label === 'system') systemParts.push(systemTextOf(text));
        else if (segment.role === 'message') {
            try {
                messages.push(JSON.parse(text));
            } catch {
                messages.push(text);
            }
        } else if (segment.role === 'tools') {
            try {
                tools = JSON.parse(text);
            } catch {
                /* 坏包就当没有 */
            }
        }
    }
    const body =
        rawBody ??
        JSON.stringify(
            {
                ...(manifest.model === undefined ? {} : { model: manifest.model }),
                ...(systemParts.length === 0 ? {} : { system: systemParts.join('\n\n') }),
                messages,
                ...(tools === undefined ? {} : { tools }),
            },
            null,
            2,
        );
    return {
        ok: true,
        at: manifest.at,
        seq: manifest.seq,
        url: manifest.url,
        method: manifest.method,
        bytes: manifest.bytes,
        sha256: manifest.sha256,
        modelKey: manifest.model ?? null,
        reconstructed: rawBody === undefined,
        missingCount: segments.filter((segment) => segment.missing).length,
        segments,
        body,
    };
}

/** 一轮一行的字节/指纹（画曲线、判 system 有没有跳变、找缓存命中掉在哪） */
export interface TurnSeriesRow {
    readonly turnId: string;
    readonly at: string;
    readonly steps: number;
    readonly seq: number;
    readonly modelKey?: string;
    readonly systemBytes: number;
    readonly toolsBytes: number;
    readonly messagesBytes: number;
    readonly totalBytes: number;
    readonly systemHash?: string;
}

/** 一轮行的数字从**最后一步**的 manifest 取（人看的是「这轮最终发了多少」） */
async function rowOfTurn(home: string, turnId: string): Promise<TurnSeriesRow | undefined> {
    const entries = await listSteps(home, turnId);
    const last = entries.at(-1);
    if (last === undefined) return undefined;
    const manifest = await readManifest(home, dayOfEntry(last), last);
    if (manifest === null) return undefined;
    const sum = (pick: (segment: SegmentRef) => boolean): number =>
        manifest.segments.filter(pick).reduce((total, segment) => total + segment.bytes, 0);
    const systemSeg =
        manifest.segments.find((segment) => segment.role === 'system') ??
        manifest.segments.find((segment) => segment.role === 'message' && segment.label === 'system');
    return {
        turnId,
        at: localISOString(new Date(last.at)),
        steps: entries.length,
        seq: last.seq,
        ...(manifest.model === undefined ? {} : { modelKey: manifest.model }),
        systemBytes: sum((segment) => segment === systemSeg),
        toolsBytes: sum((segment) => segment.role === 'tools'),
        messagesBytes: sum((segment) => segment.role === 'message' && segment !== systemSeg),
        totalBytes: manifest.segments.reduce((total, segment) => total + segment.bytes, 0),
        ...(systemSeg === undefined ? {} : { systemHash: systemSeg.sha.slice(0, 12) }),
    };
}

/**
 * 这个房间最近几轮的字节/指纹（新→旧；一轮一次 manifest 读，不看正文）。
 *
 * `note` 说明**为什么少了轮次**：房间里有 5 轮，其中 3 轮早于正文仓上线（或已被保留期清掉），
 * 于是只给 2 行 —— 不解释的话，人会以为「那三轮没发过请求」（#74 反复强调的一条：
 * 拿不到要说明原因，别给空数组让人猜）。
 */
export async function seriesOf(opts: {
    home: string;
    chatId: string;
    limit?: number;
}): Promise<{ rows: TurnSeriesRow[]; note?: string }> {
    const turns = turnsOfChat(opts.home, opts.chatId, DEFAULT_TURNS).slice(0, Math.max(1, opts.limit ?? 20));
    const rows: TurnSeriesRow[] = [];
    for (const turn of turns) {
        const row = await rowOfTurn(opts.home, turn.turnId);
        if (row !== undefined) rows.push(row);
    }
    const missing = turns.length - rows.length;
    if (turns.length === 0) {
        return { rows, note: `房间 ${opts.chatId} 最近两天的 trace 里没有轮次（span 只留最近两天）` };
    }
    if (missing === 0) return { rows };
    return {
        rows,
        note: `${String(turns.length)} 轮里有 ${String(missing)} 轮没有正文仓记录（早于 ##75 上线或已按保留期清掉），未列入`,
    };
}

/** 先选轮次再点开：只要「哪几轮、各有几步、system 多大」（数字与 `series` 同一份，字段更少） */
export async function turnsOf(opts: { home: string; chatId: string; limit?: number }): Promise<{
    rows: { turnId: string; at: string; steps: number; systemBytes: number; modelKey?: string }[];
    note?: string;
}> {
    const series = await seriesOf(opts);
    return {
        rows: series.rows.map((row) => ({
            turnId: row.turnId,
            at: row.at,
            steps: row.steps,
            systemBytes: row.systemBytes,
            ...(row.modelKey === undefined ? {} : { modelKey: row.modelKey }),
        })),
        ...(series.note === undefined ? {} : { note: series.note }),
    };
}
