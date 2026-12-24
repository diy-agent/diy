// content-store.ts —— 模型请求的**正文仓**：内容寻址 + 每请求一条 manifest（##75，用户 2026-12-12）。
//
// ## 为什么换成本地仓（用户 2026-12-12 裁「按这套做」）
//
// 旧做法（`raw-request-log.ts`，u49）是「一次请求 = 一份完整 body 存一份」。实测一天
// **3055 条请求 / 1.52GB 原文**，而其中 1.45GB 是**同一段历史被复制 10~196 遍**
// （第 k 步的请求 = 前面全部历史 + 这一步新增）。所以问题不是「要不要再存一份」，
// 是「现在存了 20 份」。
//
// 现在：**同一段文本只落一次**。
//   · `content/blobs/<ab>/<sha256>.zst` —— 内容寻址，一份文本一个 blob（system / 每条消息 / tools 各一个）；
//   · `content/requests/<day>.jsonl.zst` —— 每请求一个 zstd frame，内容是 **manifest**
//     （`segments: [{role, sha, bytes}]`），不含正文；
//   · `content/requests/<day>.idx.jsonl` —— 明文索引（含 frame 的 `start/end`，随机读只解那一帧）。
//
// 于是「看这一步发了什么」= 读 idx → 解那一帧 → 按 sha 取 blob；
// 「diff 两步」= **先比 sha 列表**，只取变了的 blob（旧实现要解整份请求再算 diff，那正是卡的来源）。
//
// ## 纪律
//
//   · **不出本机**：正文永远不发外送（连开关都不给）。回传用的骨架留在 span 上。
//   · 写是旁路：`recordRequest` 立刻返回，按天排队写，失败只记 stderr —— 不许把模型调用带崩。
//   · **不设单条上限**（用户 2026-12-12：「这条去掉，不限制」）—— 一条大的工具结果照原样存，
//     控制总量靠下面的 5GB 预算，而不是靠截断正文。
//   · 体积上限写配置文件（`~/.diy2/content.json`），超了**按整天**淘汰、**今天不删**。

import { createHash } from 'node:crypto';
import { appendFile, mkdir, readFile, readdir, rename, stat, unlink, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { compressZstdFrame, decompressZstdFrame, scanZstdFrames } from '@diy-agent/log';

import { chunksOfSystem, systemBodyOfSegment, type SystemChunkRef } from '@diy-agent/diy2-runtime';

/** 缺省体积上限 5GB（用户 2026-12-12 定）；超了按整天淘汰 */
export const DEFAULT_CONTENT_MAX_BYTES = 5 * 1024 ** 3;
/** 缺省「至少保留今天」—— 今天的文件永远不因预算被删 */
export const DEFAULT_CONTENT_MIN_DAYS = 1;
/** blob 多久没被引用就可以清（与 `retention.ts` 的调试产物一个量级） */
export const DEFAULT_BLOB_KEEP_DAYS = 7;

export interface ContentConfig {
    /** 正文仓总预算（字节，含旧 `log/request` 目录） */
    readonly maxBytes: number;
    /** 至少保留最近几天（1 = 今天不删） */
    readonly minDays: number;
    /** blob 多少天没被读写就清掉 */
    readonly blobKeepDays: number;
}

export interface BlobRef {
    readonly sha: string;
    readonly bytes: number;
}

export interface SegmentRef {
    /** `system` / `message` / `tools` / `raw` */
    readonly role: string;
    /** 消息再细一点：user / assistant / tool（查问题时一眼看出是哪条） */
    readonly label?: string;
    readonly sha: string;
    readonly bytes: number;
    /**
     * 只有 system 段带：preamble / help / vars 的切分（u16，2026-12-12）。
     *
     * **落盘时算好**，不是读时现切：「这一节当时多大」是历史事实，切分规则以后再改也不该
     * 反过来改写旧数据（同 u5 一条变一棵的思路）。旧 manifest 没有这一栏 ⇒ 读端回退现切。
     */
    readonly chunks?: readonly SystemChunkRef[];
}

/** 一条请求的 manifest（存进 `<day>.jsonl.zst`，一帧一条） */
export interface RequestManifest {
    readonly at: number;
    readonly turnId: string;
    readonly seq: number;
    readonly url: string;
    readonly method: string;
    readonly model?: string;
    /** 整份 body 的字节数与 sha（对账用：与旧格式 `bytes`/`sha256` 同义） */
    readonly bytes: number;
    readonly sha256: string;
    readonly segments: readonly SegmentRef[];
}

/** idx 一行：**不含 segments**（那是 manifest 的事），但带 frame 的字节区间 */
export interface ManifestIndexEntry {
    readonly at: number;
    readonly turnId: string;
    readonly seq: number;
    readonly bytes: number;
    readonly sha256: string;
    readonly model?: string;
    readonly start: number;
    readonly end: number;
}

export function contentDirOf(home: string): string {
    return join(home, 'content');
}

export function requestsDirOf(home: string): string {
    return join(contentDirOf(home), 'requests');
}

export function blobsDirOf(home: string): string {
    return join(contentDirOf(home), 'blobs');
}

function blobPathOf(home: string, sha: string): string {
    return join(blobsDirOf(home), sha.slice(0, 2), `${sha}.zst`);
}

function dayKeyOf(at: number): string {
    const d = new Date(at);
    const pad = (n: number): string => String(n).padStart(2, '0');
    return `${String(d.getFullYear())}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function sha256Of(text: string): string {
    return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** 读配置：`~/.diy2/content.json`；坏文件当没写（观测是旁路，不该因为配置坏了起不来） */
export async function loadContentConfig(home: string): Promise<ContentConfig> {
    const env = process.env['DIY2_CONTENT_MAX_BYTES'];
    const fallback: ContentConfig = {
        maxBytes: env !== undefined && Number(env) > 0 ? Number(env) : DEFAULT_CONTENT_MAX_BYTES,
        minDays: DEFAULT_CONTENT_MIN_DAYS,
        blobKeepDays: DEFAULT_BLOB_KEEP_DAYS,
    };
    try {
        const raw = JSON.parse(await readFile(join(home, 'content.json'), 'utf8')) as Record<string, unknown>;
        const num = (key: string, dflt: number): number => {
            const value = raw[key];
            return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : dflt;
        };
        return {
            maxBytes: num('maxBytes', fallback.maxBytes),
            minDays: num('minDays', fallback.minDays),
            blobKeepDays: num('blobKeepDays', fallback.blobKeepDays),
        };
    } catch {
        return fallback;
    }
}

/** 今天被写过/读过的 sha（避免每次命中都 utimes 一次） */
const touchedToday = new Set<string>();

async function touch(sha: string, path: string): Promise<void> {
    const key = `${dayKeyOf(Date.now())}:${sha}`;
    if (touchedToday.has(key)) return;
    touchedToday.add(key);
    try {
        const now = new Date();
        await utimes(path, now, now);
    } catch {
        /* 旁路 */
    }
}

/** 存一段文本 → blob（已存在就直接复用：**这就是去重**） */
export async function putBlob(home: string, text: string): Promise<BlobRef> {
    const sha = sha256Of(text);
    const path = blobPathOf(home, sha);
    const bytes = Buffer.byteLength(text, 'utf8');
    try {
        await stat(path);
        await touch(sha, path);
        return { sha, bytes };
    } catch {
        /* 没有 → 写 */
    }
    await mkdir(join(blobsDirOf(home), sha.slice(0, 2)), { recursive: true });
    // 先写临时名再 rename：并发/崩溃时不会留下半个 blob（内容寻址，同名同内容）
    const tmp = `${path}.tmp-${String(process.pid)}-${String(Math.random()).slice(2, 8)}`;
    await writeFile(tmp, compressZstdFrame(text));
    await rename(tmp, path);
    touchedToday.add(`${dayKeyOf(Date.now())}:${sha}`);
    return { sha, bytes };
}

/** 读回一段正文；blob 已被淘汰就返回 null（**不改口**：不拿截断串冒充原文） */
export async function readBlob(home: string, sha: string): Promise<string | null> {
    const path = blobPathOf(home, sha);
    try {
        const buf = await readFile(path);
        const scan = scanZstdFrames(buf);
        const first = scan.frames[0];
        if (first === undefined) return null;
        await touch(sha, path);
        return decompressZstdFrame(buf, first).toString('utf8');
    } catch {
        return null;
    }
}

/** 一次原始请求（与 `RawRequestCapture` 同形） */
export interface RawCaptureInput {
    readonly at: number;
    readonly turnId: string;
    readonly seq: number;
    readonly url: string;
    readonly method: string;
    readonly body: string;
}

/**
 * 把一份原始 body 拆成 segments。
 *
 * 拆的粒度 = **diff 的粒度**：system 一段、每条消息一段、tools 一段。
 * 这样「第 10 步与第 9 步」的差异只剩「多出来的那条消息」，而不是几十 KB 的整份文本。
 */
export function segmentsOfBody(body: string): { segments: { role: string; label?: string; text: string }[]; model?: string } {
    let parsed: unknown;
    try {
        parsed = JSON.parse(body);
    } catch {
        // 不是 JSON（极少数 provider 或坏包）：整份当一段存，别丢
        return { segments: [{ role: 'raw', text: body }] };
    }
    if (typeof parsed !== 'object' || parsed === null) return { segments: [{ role: 'raw', text: body }] };
    const obj = parsed as Record<string, unknown>;
    const segments: { role: string; label?: string; text: string }[] = [];
    if (typeof obj['system'] === 'string') segments.push({ role: 'system', text: obj['system'] });
    const messages = obj['messages'];
    if (Array.isArray(messages)) {
        for (const message of messages) {
            const label =
                typeof message === 'object' && message !== null && typeof (message as { role?: unknown }).role === 'string'
                    ? (message as { role: string }).role
                    : undefined;
            segments.push({
                role: 'message',
                ...(label === undefined ? {} : { label }),
                text: JSON.stringify(message),
            });
        }
    }
    if (Array.isArray(obj['tools']) && obj['tools'].length > 0) {
        segments.push({ role: 'tools', text: JSON.stringify(obj['tools']) });
    }
    const model = typeof obj['model'] === 'string' ? obj['model'] : undefined;
    return { segments, ...(model === undefined ? {} : { model }) };
}

/** 每天一条写队列：保证同一文件的 append 顺序（不同天可以并行） */
const queues = new Map<string, Promise<void>>();

function enqueue(day: string, task: () => Promise<void>): void {
    const previous = queues.get(day) ?? Promise.resolve();
    queues.set(
        day,
        previous.then(task).catch((error: unknown) => {
            try {
                process.stderr.write(
                    `[diy2] 内容仓写入失败：${error instanceof Error ? error.message : String(error)}\n`,
                );
            } catch {
                /* 连 stderr 都写不了就算了 */
            }
        }),
    );
}

/** 一次请求的 manifest 追加；**同步返回**（写是旁路，不进模型调用的关键路径） */
export function recordRequest(home: string, input: RawCaptureInput): void {
    const day = dayKeyOf(input.at);
    enqueue(day, async () => {
        const { segments, model } = segmentsOfBody(input.body);
        const refs: SegmentRef[] = [];
        for (const segment of segments) {
            const blob = await putBlob(home, segment.text);
            // system 段顺带切好分节（写侧算一次，读端直接用）：两种存法都认 ——
            // 顶层 `system` 是纯文本，OpenAI 形状的 `messages[0]` 是整条 message 的 JSON。
            const systemBody = systemBodyOfSegment(segment);
            refs.push({
                role: segment.role,
                ...(segment.label === undefined ? {} : { label: segment.label }),
                sha: blob.sha,
                bytes: blob.bytes,
                ...(systemBody === null ? {} : { chunks: chunksOfSystem(systemBody) }),
            });
        }
        const dir = requestsDirOf(home);
        await mkdir(dir, { recursive: true });
        const bodyPath = join(dir, `${day}.jsonl.zst`);
        const manifest: RequestManifest = {
            at: input.at,
            turnId: input.turnId,
            seq: input.seq,
            url: input.url,
            method: input.method,
            ...(model === undefined ? {} : { model }),
            bytes: Buffer.byteLength(input.body, 'utf8'),
            sha256: sha256Of(input.body),
            segments: refs,
        };
        const frame = compressZstdFrame(JSON.stringify(manifest));
        const start = await sizeOf(bodyPath);
        await appendFile(bodyPath, frame);
        const entry: ManifestIndexEntry = {
            at: manifest.at,
            turnId: manifest.turnId,
            seq: manifest.seq,
            bytes: manifest.bytes,
            sha256: manifest.sha256,
            ...(model === undefined ? {} : { model }),
            start,
            end: start + frame.length,
        };
        await appendFile(join(dir, `${day}.idx.jsonl`), `${JSON.stringify(entry)}\n`);
    });
}

async function sizeOf(path: string): Promise<number> {
    try {
        return (await stat(path)).size;
    } catch {
        return 0;
    }
}

/** 所有天的 idx 文件名（新→旧） */
async function daysOf(home: string): Promise<string[]> {
    try {
        const names = await readdir(requestsDirOf(home));
        const days = new Set<string>();
        for (const name of names) {
            const match = /^(\d{4}-\d{2}-\d{2})\.idx\.jsonl$/.exec(name);
            if (match !== null) days.add(match[1] as string);
        }
        return [...days].sort((a, b) => b.localeCompare(a));
    } catch {
        return [];
    }
}

/** 某一轮的全部 step 索引（转出 `show` 用的列表；不读正文） */
export async function listSteps(home: string, turnId: string): Promise<ManifestIndexEntry[]> {
    const out: ManifestIndexEntry[] = [];
    for (const day of await daysOf(home)) {
        const text = await readFile(join(requestsDirOf(home), `${day}.idx.jsonl`), 'utf8').catch(() => '');
        for (const line of text.split('\n')) {
            if (line === '') continue;
            try {
                const entry = JSON.parse(line) as ManifestIndexEntry;
                if (entry.turnId === turnId) out.push(entry);
            } catch {
                /* 坏行跳过 */
            }
        }
    }
    return out.sort((a, b) => a.seq - b.seq);
}

/** 按索引取一条 manifest：只解那一帧（zstd 多 frame 的用处就在这里） */
export async function readManifest(home: string, day: string, entry: ManifestIndexEntry): Promise<RequestManifest | null> {
    const buf = await readFile(join(requestsDirOf(home), `${day}.jsonl.zst`)).catch(() => null);
    if (buf === null) return null;
    try {
        const text = decompressZstdFrame(buf, { start: entry.start, end: entry.end }).toString('utf8');
        return JSON.parse(text) as RequestManifest;
    } catch {
        return null;
    }
}

/** 这条索引属于哪天 */
export function dayOfEntry(entry: ManifestIndexEntry): string {
    return dayKeyOf(entry.at);
}

export interface SegmentDiff {
    /** 只在这一步之后出现的（新增） */
    readonly added: readonly SegmentRef[];
    /** 变了 sha 的（同位置不同类型，按 role+label 对齐后比较） */
    readonly changed: readonly { readonly before: SegmentRef; readonly after: SegmentRef }[];
    /** 消失的 */
    readonly removed: readonly SegmentRef[];
}

/**
 * 比两步的 segment 列表：**先比 sha，再决定要不取正文**。
 *
 * 为什么按「最长公共前后缀」而不是逐条对位：模型请求的形态就是「前面全一样 + 尾部新增」，
 * 前缀对齐才符合实际；对位比较会把「中间插入一条」放大成后面全变了。
 */
export function diffSegments(before: readonly SegmentRef[], after: readonly SegmentRef[]): SegmentDiff {
    let prefix = 0;
    while (prefix < before.length && prefix < after.length && (before[prefix] as SegmentRef).sha === (after[prefix] as SegmentRef).sha) {
        prefix += 1;
    }
    let suffix = 0;
    while (
        suffix < before.length - prefix &&
        suffix < after.length - prefix &&
        (before[before.length - 1 - suffix] as SegmentRef).sha === (after[after.length - 1 - suffix] as SegmentRef).sha
    ) {
        suffix += 1;
    }
    const removed = before.slice(prefix, before.length - suffix);
    const added = after.slice(prefix, after.length - suffix);
    const changed: { before: SegmentRef; after: SegmentRef }[] = [];
    const pairCount = Math.min(removed.length, added.length);
    for (let i = 0; i < pairCount; i += 1) {
        const a = removed[i] as SegmentRef;
        const b = added[i] as SegmentRef;
        // 同一个 role（同一条消息位置）→ 是「改了」，不是「删了又加」
        if (a.role === b.role && a.label === b.label) changed.push({ before: a, after: b });
    }
    return {
        added: added.filter((seg) => !changed.some((pair) => pair.after.sha === seg.sha)),
        changed,
        removed: removed.filter((seg) => !changed.some((pair) => pair.before.sha === seg.sha)),
    };
}

/** 目录里所有 `<day>.*` 的体量（按天汇总） */
async function sizesByDayOf(dir: string): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    let names: string[];
    try {
        names = await readdir(dir);
    } catch {
        return out;
    }
    for (const name of names) {
        const match = /^(\d{4}-\d{2}-\d{2})\./.exec(name);
        if (match === null) continue;
        const day = match[1] as string;
        const size = await sizeOf(join(dir, name));
        out.set(day, (out.get(day) ?? 0) + size);
    }
    return out;
}

export interface SweepResult {
    readonly removedDays: readonly string[];
    readonly removedBlobs: number;
    readonly bytes: number;
    /** 淘汰后仍超预算（通常因为「今天自己就超了」） */
    readonly overBudget: boolean;
}

/** 维护任务要的「一句话摘要 + 结构化数字」 */
export interface ContentSweepSummary {
    readonly summary: string;
    readonly stats: Record<string, number>;
}

/** 把一次 sweep 的结果翻成人读摘要（调度器 / 子进程共用同一份措辞） */
export function summarizeContentSweep(swept: SweepResult): ContentSweepSummary {
    const mb = Math.round(swept.bytes / 1024 / 1024);
    const stats = {
        removedDays: swept.removedDays.length,
        removedBlobs: swept.removedBlobs,
        bytes: swept.bytes,
    };
    if (swept.overBudget) {
        return {
            summary: `淘汰 ${String(swept.removedDays.length)} 天 / ${String(swept.removedBlobs)} 个 blob（${String(mb)} MB）；仍超预算（今天自己就超了，按规矩今天不删）`,
            stats,
        };
    }
    if (swept.removedDays.length === 0 && swept.removedBlobs === 0) {
        return { summary: '无需淘汰（预算内、没有孤儿 blob）', stats };
    }
    return {
        summary: `淘汰 ${String(swept.removedDays.length)} 天 / ${String(swept.removedBlobs)} 个 blob（${String(mb)} MB）`,
        stats,
    };
}

/**
 * 体积纪律：**按整天**淘汰，今天永远不删；然后清掉久未引用的 blob。
 *
 * 为什么按整天：一天的文件共用 idx（偏移量），就地截断等于把索引全弄错 ——
 * 删就整份删。
 */
export async function sweepContent(
    home: string,
    options?: { readonly now?: number; readonly config?: ContentConfig },
): Promise<SweepResult> {
    const config = options?.config ?? (await loadContentConfig(home));
    const now = options?.now ?? Date.now();
    const today = dayKeyOf(now);

    const perDay = new Map<string, number>();
    const addAll = (map: Map<string, number>): void => {
        for (const [day, size] of map) perDay.set(day, (perDay.get(day) ?? 0) + size);
    };
    addAll(await sizesByDayOf(requestsDirOf(home)));
    // 旧格式（一条一条整份）一起计入预算，也一起淘汰（用户 2026-12-12：滚动淘汰，不转换）
    addAll(await sizesByDayOf(join(home, 'log', 'request')));

    let total = [...perDay.values()].reduce((sum, size) => sum + size, 0);
    const removedDays: string[] = [];
    let removedBytes = 0;
    const candidates = [...perDay.keys()].filter((day) => day !== today).sort();
    for (const day of candidates) {
        if (total <= config.maxBytes) break;
        const size = perDay.get(day) ?? 0;
        await unlinkIfExists(join(requestsDirOf(home), `${day}.jsonl.zst`));
        await unlinkIfExists(join(requestsDirOf(home), `${day}.idx.jsonl`));
        await unlinkIfExists(join(home, 'log', 'request', `${day}.jsonl.zst`));
        await unlinkIfExists(join(home, 'log', 'request', `${day}.idx.jsonl`));
        removedDays.push(day);
        removedBytes += size;
        total -= size;
    }

    // 孤儿 blob：久未被读写（`putBlob` / `readBlob` 会 touch mtime）
    const removedBlobs = await sweepBlobs(home, now, config.blobKeepDays);
    return {
        removedDays,
        removedBlobs,
        bytes: removedBytes,
        overBudget: total > config.maxBytes,
    };
}

/** 扫描 blob 时的并发度：真机 18.5 万个文件，串行 stat 要 25~55s；并发后由磁盘/线程池封顶 */
const BLOB_SWEEP_CONCURRENCY = 16;

/** 清掉 `blobKeepDays` 天没人碰过的 blob（内容寻址：没人引用的就是孤儿） */
async function sweepBlobs(home: string, now: number, keepDays: number): Promise<number> {
    const root = blobsDirOf(home);
    const deadline = now - keepDays * 24 * 3600 * 1000;
    let removed = 0;
    let shards: string[];
    try {
        shards = await readdir(root);
    } catch {
        return 0;
    }
    for (const shard of shards) {
        const dir = join(root, shard);
        let names: string[];
        try {
            names = await readdir(dir);
        } catch {
            continue;
        }
        let next = 0;
        const worker = async (): Promise<void> => {
            for (;;) {
                const index = next;
                next += 1;
                if (index >= names.length) return;
                const path = join(dir, names[index] as string);
                try {
                    const info = await stat(path);
                    if (info.mtimeMs >= deadline) continue;
                    await unlink(path);
                    removed += 1;
                } catch {
                    /* 删不掉就下次再说 */
                }
            }
        };
        await Promise.all(
            Array.from({ length: Math.min(BLOB_SWEEP_CONCURRENCY, names.length) }, () => worker()),
        );
    }
    return removed;
}

async function unlinkIfExists(path: string): Promise<void> {
    try {
        await unlink(path);
    } catch {
        /* 没有就算了 */
    }
}
