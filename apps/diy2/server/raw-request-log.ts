// raw-request-log.ts —— **逐字节的原始请求体**落盘（u49）。
//
// ── 为什么要单独一份（用户 2026-12-10）──
//   span 上那份正文有预算（每请求 8KB，system 再分一半），44KB 的 system 进去只剩 4KB
//   —— 那不是「原始请求」，是摘要。要做「复现 / 对账 / 真看发了什么」，必须另存一份真的。
//   分工：span = 观测（元数据 + 截断正文），会话日志 = 差异的口径，**raw = 史料**。
//
// ── 存法（用户 2026-12-10 裁：按天一文件 + zstd 多 frame）──
//   `<dir>/<YYYY-MM-DD>.jsonl.zst`：**一条记录 = 一个独立 zstd frame**，追加即可。
//   为什么这样而不是 gzip：gzip 是单条流，第 N 条只能从头解；zstd 的 frame 边界
//   **不解压就能扫出来**（见 `@diy-agent/log` 的 `zstd-frames.ts`），随机读 = 解那一帧。
//   崩溃最多丢最后一个不完整 frame，前面的都完好。
//
//   `<dir>/<YYYY-MM-DD>.idx.jsonl`：明文索引，一行一条 `{turnId, seq, start, end, sha256, …}`。
//   为什么要索引而不是每次扫 frame：**按 turnId+seq 找**是主路径，索引里一眼命中；
//   扫 frame 只拿来兜底（索引丢了还能按顺序解出来找）。
//
// ── 纪律 ──
//   · **不出本机**：raw 永远不跟着外送走（没有开关，免得手滑）。
//   · `Authorization` 之类**不落盘**（`headers` 只记「有没有 + 来源」，与 `redact.ts` 同口径）。
//   · 写失败只记日志，绝不把模型调用带崩（与 request-log 同一条：观测是旁路）。

import { createHash } from 'node:crypto';
import { appendFile, mkdir, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';

import { compressZstdFrame, decompressZstdFrame, scanZstdFrames } from '@diy-agent/log';

/** 一条 raw 请求索引 */
export interface RawRequestIndexEntry {
    readonly at: number;
    readonly turnId: string;
    readonly botId?: string;
    /** 这一轮里第几次请求（1 起；与 span 上的 `requestIndex` 同序） */
    readonly seq: number;
    readonly modelKey?: string;
    readonly url: string;
    readonly method: string;
    /** 请求体字节（UTF-8 真字节） */
    readonly bytes: number;
    /** 请求体的 sha256（十六进制全长）：读出来的那份要能对上它 */
    readonly sha256: string;
    /** 在 `.jsonl.zst` 里的字节区间（zstd frame 边界，不含末尾） */
    readonly start: number;
    readonly end: number;
}

export interface RawRequestInput {
    readonly dir: string;
    readonly at: number;
    readonly turnId: string;
    readonly botId?: string;
    readonly seq: number;
    readonly modelKey?: string;
    readonly url: string;
    readonly method: string;
    /** **原始请求体文本**（上游真正收到的那个字节序列） */
    readonly body: string;
}

export interface RawRequestRecord extends RawRequestIndexEntry {
    /** 解压并校验过的原始请求体 */
    readonly body: string;
}

export type RawRequestReadResult =
    | { readonly ok: true; readonly record: RawRequestRecord }
    | { readonly ok: false; readonly reason: string };

function dayKeyOf(at: number): string {
    const date = new Date(at);
    const pad = (value: number, width: number): string => String(value).padStart(width, '0');
    return `${pad(date.getFullYear(), 4)}-${pad(date.getMonth() + 1, 2)}-${pad(date.getDate(), 2)}`;
}

function sha256Of(text: string): string {
    return createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * 写入串行化：同一天的文件必须**按顺序**追加，否则两帧的偏移会互相踩
 * （先算 size 再 append 时，若是并发就会拿到同一个起点）。
 */
const queues = new Map<string, Promise<void>>();

/**
 * 追加一条 raw 请求。**返回 void**：调用方是请求热路径，不该等磁盘
 * （失败只写 stderr；与 span 导出同一条纪律）。
 */
export function appendRawRequest(input: RawRequestInput): void {
    const day = dayKeyOf(input.at);
    const previous = queues.get(day) ?? Promise.resolve();
    const next = previous
        .then(() => writeOne(input, day))
        .catch((error: unknown) => {
            try {
                process.stderr.write(
                    `[diy2] raw request 落盘失败：${error instanceof Error ? error.message : String(error)}\n`,
                );
            } catch {
                // 连 stderr 都写不了就算了：观测是旁路
            }
        });
    queues.set(day, next);
}

async function writeOne(input: RawRequestInput, day: string): Promise<void> {
    await mkdir(input.dir, { recursive: true });
    const bodyPath = join(input.dir, `${day}.jsonl.zst`);
    const frame = compressZstdFrame(input.body);
    // 起点 = 追加前的文件长度。用 `appendFile` 的返回拿不到 offset，所以先 stat 一次
    // （同一目录写入被上面的队列串行化，这里不会有并发误差）。
    const start = await sizeOf(bodyPath);
    await appendFile(bodyPath, frame);
    const entry: RawRequestIndexEntry = {
        at: input.at,
        turnId: input.turnId,
        ...(input.botId === undefined ? {} : { botId: input.botId }),
        seq: input.seq,
        ...(input.modelKey === undefined ? {} : { modelKey: input.modelKey }),
        url: input.url,
        method: input.method,
        bytes: Buffer.byteLength(input.body, 'utf8'),
        sha256: sha256Of(input.body),
        start,
        end: start + frame.length,
    };
    await appendFile(join(input.dir, `${day}.idx.jsonl`), `${JSON.stringify(entry)}\n`);
}

async function sizeOf(path: string): Promise<number> {
    try {
        const { stat } = await import('node:fs/promises');
        return (await stat(path)).size;
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
        throw error;
    }
}

/**
 * 读某一条 raw 请求（按 `turnId + seq` 定位）。
 *
 * 索引按天分文件 → 新的先看（刚发生的请求大概率在最近那份里）。
 * 找不到就**明说为什么**（没存 / 已被轮转），不拿 span 上截断的正文冒充。
 */
export async function readRawRequest(opts: {
    dir: string;
    turnId: string;
    seq: number;
}): Promise<RawRequestReadResult> {
    let names: string[];
    try {
        names = await readdir(opts.dir);
    } catch {
        return { ok: false, reason: `没有 raw 目录（${opts.dir}）—— 这个数据根还没存过原始请求` };
    }
    const indexFiles = names
        .filter((name) => name.endsWith('.idx.jsonl'))
        .sort()
        .reverse();
    for (const name of indexFiles) {
        let text: string;
        try {
            text = await readFile(join(opts.dir, name), 'utf8');
        } catch {
            continue;
        }
        for (const line of text.split('\n')) {
            if (line.trim() === '') continue;
            let entry: RawRequestIndexEntry;
            try {
                entry = JSON.parse(line) as RawRequestIndexEntry;
            } catch {
                continue; // 半行（正在写）：跳过
            }
            if (entry.turnId !== opts.turnId || entry.seq !== opts.seq) continue;
            return loadOne(opts.dir, name, entry);
        }
    }
    return {
        ok: false,
        reason: `索引里没有 turnId=${opts.turnId} 的第 ${String(opts.seq)} 次请求（没存 / 已按体积或天数轮转掉）`,
    };
}

async function loadOne(dir: string, indexName: string, entry: RawRequestIndexEntry): Promise<RawRequestReadResult> {
    const day = indexName.replace(/\.idx\.jsonl$/, '');
    const bodyPath = join(dir, `${day}.jsonl.zst`);
    let buffer: Buffer;
    try {
        buffer = await readFile(bodyPath);
    } catch {
        return { ok: false, reason: `索引里有这一条，但 ${day}.jsonl.zst 已经不在了（被轮转删掉）` };
    }
    try {
        const body = decompressZstdFrame(buffer, { start: entry.start, end: entry.end }).toString('utf8');
        const actual = sha256Of(body);
        if (actual !== entry.sha256) {
            return {
                ok: false,
                reason: `解出来的请求体和索引里的指纹对不上（${actual.slice(0, 12)} ≠ ${entry.sha256.slice(0, 12)}）—— 文件被改过`,
            };
        }
        return { ok: true, record: { ...entry, body } };
    } catch (error) {
        // 索引指的区间解不开：可能帧被截断（崩溃）或索引与数据错位
        return {
            ok: false,
            reason: `那一帧解不开（${error instanceof Error ? error.message : String(error)}）—— 文件可能写到一半崩过`,
        };
    }
}

/** 扫某天的 frame 数（排障用：判断「追加还在不在动」） */
export async function scanRawFrames(dir: string, day: string): Promise<number> {
    const buffer = await readFile(join(dir, `${day}.jsonl.zst`));
    return scanZstdFrames(buffer).frames.length;
}
