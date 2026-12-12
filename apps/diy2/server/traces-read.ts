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
//
// 「房间 → 轮次」的主路**不在这里**（2026-12-12）：真源在会话/房间域的 `turns` 表
// （`@diy-agent/entity-runtime` 的 `roomTurns`，对外就是 `api.chat.turns`），
// 由装配层用 `turns` 参数**注入**进来。本文件里的 `turnsOfRoom`（扫 trace 骨架）只当
// **兼容回退**：老数据没有 turns 行、或调用方没注入源时才走它 —— trace 只留两天、会被采样，
// 拿它当索引是本末倒置（#74 原话：「找 turnId 只能翻 trace jsonl，很痛」）。

import { dayOfEntry, listSteps, readBlob, readManifest, type SegmentRef } from './content-store';
import { recentSpansFromDisk } from './trace-disk';
import { readTurnContent, systemTextOf, type ContentReport } from './traces-content';

/** 一轮怎么定位：给 turnId 最直接；只有房间时按「最近一轮」找 */
export interface TurnQuery {
    readonly home: string;
    readonly turnId?: string;
    readonly roomId?: string;
    /** 只取这个房间**最近**的一轮（与 `roomId` 配合；缺省 true） */
    readonly latest?: boolean;
    /** 只取这一步的 system 全文（其余步只给 sha / 字节） */
    readonly seq?: number;
    /** 从第几步起（长轮次只看后半段） */
    readonly sinceSeq?: number;
    /** 最多几步（取**最后** N 步：人通常关心刚刚发生了什么） */
    readonly limit?: number;
    /**
     * 房间 → 轮次的**主路**（会话/房间域的 `turns` 表，由装配层注入）。
     *
     * 不给就退回 `turnsOfRoom`（扫 trace 骨架）—— 那是兼容回退，不是主路。
     */
    readonly turns?: RoomTurnsSource;
}

/** 房间 → 轮次（新→旧）。主路 = `roomTurns`（`turns` 表）；trace 骨架只在它给不出时当回退 */
export type RoomTurnsSource = (roomId: string, limit: number) => readonly TurnRef[];

/** 一次「按房间找轮次」的上限：再多也不是人一次看得完的 */
const DEFAULT_TURNS = 5000;

export interface TurnRef {
    readonly turnId: string;
    readonly at: string;
}

/**
 * 这个房间最近的轮次（新→旧）—— **兼容回退**，不是主路。
 *
 * 数据来自 trace 骨架的 `diy2.room.id` + `diy2.turn.id`。主路是注入的 `RoomTurnsSource`
 * （会话/房间域的 `turns` 表，见 `roomTurnsOf`）：trace 只留两天、会被采样，
 * 只在「那房间还没有 turns 行（老数据）/ 调用方没注入源」时还靠它兜底。
 */
export function turnsOfRoom(home: string, roomId: string, limit = DEFAULT_TURNS): TurnRef[] {
    const { spans } = recentSpansFromDisk({ home, roomId, limit });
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
 * 房间 → 轮次：先问主路（注入的会话/房间域源），它给不出时才扫 trace 骨架。
 *
 * 为什么这样分：轮次索引属于会话/房间域（那是「这个房间跑过什么」的真源），
 * 而 trace 只留两天且可能被采样 —— 它只能当「老数据 / 没有主路」的兼容回退。
 */
export function roomTurnsOf(query: {
    home: string;
    roomId: string;
    limit?: number;
    turns?: RoomTurnsSource;
}): readonly TurnRef[] {
    const limit = query.limit ?? DEFAULT_TURNS;
    const fromIndex = query.turns?.(query.roomId, limit) ?? [];
    if (fromIndex.length > 0) return fromIndex;
    return turnsOfRoom(query.home, query.roomId, limit);
}

/**
 * 把 `turnId?` / `roomId?` 解析成确定的一轮。
 *
 * 解析不出时**给原因**（`note`），不返回空 id 让人去猜「是不是没请求过」——
 * 这是 #74 反复强调的一条：拿不到要说明为什么。
 */
export function resolveTurn(
    query: Pick<TurnQuery, 'home' | 'turnId' | 'roomId' | 'latest' | 'turns'>,
): { turnId: string; note?: undefined } | { turnId?: undefined; note: string } {
    const explicit = query.turnId?.trim();
    if (explicit !== undefined && explicit !== '') return { turnId: explicit };
    const roomId = query.roomId?.trim();
    if (roomId === undefined || roomId === '') {
        return { note: '要么给 turnId，要么给 roomId（两者都没有时无从定位一轮）' };
    }
    const turns = roomTurnsOf({
        home: query.home,
        roomId,
        ...(query.turns === undefined ? {} : { turns: query.turns }),
    });
    const first = turns[0];
    if (first === undefined) {
        return {
            note: `房间 ${roomId} 在轮次索引（turns 表）与最近两天的 trace 骨架里都没有轮次（更早的轮次请直接给 turnId）`,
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
        at: new Date(last.at).toISOString(),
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
    roomId: string;
    limit?: number;
    /** 房间 → 轮次的主路（缺省 = 扫 trace 骨架的兼容回退） */
    turns?: RoomTurnsSource;
}): Promise<{ rows: TurnSeriesRow[]; note?: string }> {
    const turns = roomTurnsOf({
        home: opts.home,
        roomId: opts.roomId,
        ...(opts.turns === undefined ? {} : { turns: opts.turns }),
    }).slice(0, Math.max(1, opts.limit ?? 20));
    const rows: TurnSeriesRow[] = [];
    for (const turn of turns) {
        const row = await rowOfTurn(opts.home, turn.turnId);
        if (row !== undefined) rows.push(row);
    }
    const missing = turns.length - rows.length;
    if (turns.length === 0) {
        return { rows, note: `房间 ${opts.roomId} 在轮次索引（turns 表）与最近两天的 trace 骨架里都没有轮次` };
    }
    if (missing === 0) return { rows };
    return {
        rows,
        note: `${String(turns.length)} 轮里有 ${String(missing)} 轮没有正文仓记录（早于 ##75 上线或已按保留期清掉），未列入`,
    };
}

/** 先选轮次再点开：只要「哪几轮、各有几步、system 多大」（数字与 `series` 同一份，字段更少） */
export async function turnsOf(opts: {
    home: string;
    roomId: string;
    limit?: number;
    /** 房间 → 轮次的主路（缺省 = 扫 trace 骨架的兼容回退） */
    turns?: RoomTurnsSource;
}): Promise<{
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
