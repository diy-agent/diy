// request-log.ts —— 每次 LLM 请求真正发出去的是什么（u142）。
//
// ── 为什么要它（用户 2026-12-06）──
//   「需要一个完整的每请求实际上下文内容的树形 UI，表现出系统和 user 消息内的变更」
//   「揣摩一下如何能更好的观测上下文实际发了啥，做到心中有底」
//
// 上下文树（context-tree.ts）只能看**估算**，因为产品里从没留过请求体。
// 这个模块补那一步：在真正发请求的地方旁路记一份，于是「实际发了什么」不再是推理。
//
// ── 记什么、不记什么（这三条决定它能不能长期开着）──
//   · **记结构，不记全文**：每次请求按段（system / tools / messages）记字节数与指纹，
//     消息按条记 role + 长度 + 前 80 字摘要。一次 20 万 token 的请求 ≈ 800KB 原文，
//     全存下来一天就是几个 G —— 而且里面有用户原话与工具输出，属于会话数据，
//     不该抄第二份（这条纪律沿用 `case-capture.ts`）。
//   · **全文可选**：`fullText` 打开才存原文，且只留最近 N 次（默认 20），用于「我要看这一次到底发了啥」。
//   · **永不抛**：它在 HTTP 热路径上。写失败只丢一条诊断，不能让请求失败。
//
// ── 指纹怎么算（这是 diff 功能的基础，u144）──
//   `hash()` 对每段内容取一个短哈希。两次请求同一段哈希相同 = 没变，
//   变了就能立刻定位到「是哪一段变了」，不用逐字节比。这比存两份全文再 diff 便宜两个数量级。

import { createHash } from 'node:crypto';

/** 一条消息的摘要（不是全文） */
export interface RequestMessageDigest {
    readonly role: string;
    /** 参与请求的字节数（JSON 长度） */
    readonly bytes: number;
    /** 内容指纹：变了说明这条消息变了 */
    readonly hash: string;
    /** 前 80 字（给人扫一眼用的上下文；不含全文） */
    readonly preview: string;
    /** 有几个 part（多模态 / 工具调用时 > 1） */
    readonly parts?: number;
}

/** 一次请求里的一段（system / tools / messages 之一） */
export interface RequestSegmentDigest {
    readonly kind: 'system' | 'tools' | 'messages';
    readonly bytes: number;
    readonly hash: string;
    /** 消息段才有：逐条摘要 */
    readonly messages?: readonly RequestMessageDigest[];
    /** 工具段才有：每个工具的名字与大小 */
    readonly tools?: readonly { readonly name: string; readonly bytes: number; readonly hash: string }[];
    /** system 段才有：每行的指纹（用于「system 里哪一节变了」） */
    readonly systemChunks?: readonly { readonly label: string; readonly bytes: number; readonly hash: string }[];
}

export interface RequestRecord {
    /** 毫秒时间戳 */
    readonly at: number;
    /** 归属（钩子处天然有，代理方案拿不到） */
    readonly turnId?: string;
    readonly botId?: string;
    readonly modelKey?: string;
    /** 这次请求的三段（顺序固定 system → tools → messages） */
    readonly segments: readonly RequestSegmentDigest[];
    /** 合计字节（三段之和；用来对账「上游报的 token 涨了，是哪里涨的」） */
    readonly bytes: number;
    /**
     * 可选的全文本地副本（`digestRequest(..., { fullText: true })` 才有）。
     *
     * 为什么本地要存（u50，用户 2026-12-10）：span 上的正文有预算（每请求 4KB 级），
     * 界面上那份 system 因此是**截断版**（真机实测 4.0KB vs 实际 38.7KB）。要做「界面显示
     * = 实际发出」的对账，本机必须有一份真的 —— 它是本地史料，**不跟着外送走**。
     */
    readonly fullText?: { readonly system?: string; readonly messages?: unknown; readonly tools?: unknown };
    /** 全文没存全的原因（超本地上限时写这里，人看得到为什么缺） */
    readonly fullTextNote?: string;
}

function hash(text: string): string {
    // 8 字节足够区分「变没变」；不用全长 64 位十六进制，日志里太吵
    return createHash('sha256').update(text).digest('hex').slice(0, 12);
}

/**
 * 真实 **UTF-8 字节数**（不是 `.length`）。
 *
 * 为什么纠这条：第一版写的是 `text.length` —— 那是 UTF-16 code unit 数，中文只算 1
 * （`'中文测试'.length` = 4，真字节 = 12）。差 3 倍意味着「脱敏阈值 / 预算判断」全算错，
 * 而且是**只会低估**的方向：越中文越乐观。上游报的 token 是按真字节折算的，两边对不上账。
 */
function bytesOf(value: unknown): { bytes: number; text: string } {
    if (typeof value === 'string') return { bytes: Buffer.byteLength(value, 'utf8'), text: value };
    const text = JSON.stringify(value) ?? '';
    return { bytes: Buffer.byteLength(text, 'utf8'), text };
}

/** 摘要：去掉换行、压到 80 字（消息预览用） */
function previewOf(value: unknown): string {
    const text = typeof value === 'string' ? value : (JSON.stringify(value) ?? '');
    return text.replace(/\s+/g, ' ').trim().slice(0, 80);
}

/**
 * 把 system 文本按**小节**切开，每节一个指纹。
 *
 * 为什么按行切而不是按字符：system 是「产品约定 + persona + 上下文变量树 + 工具提示」
 * 拼起来的，每节几乎都以 `#` 或 `**` 开头。按行切能定位到「是 units 那节变了」
 * 而不是干巴巴一句「system 变了」。
 */
function chunksOfSystem(system: string): { label: string; bytes: number; hash: string }[] {
    if (system === '') return [];
    const lines = system.split('\n');
    const chunks: { label: string; text: string }[] = [];
    let current: { label: string; lines: string[] } | undefined;
    for (const line of lines) {
        // 小节起点：markdown 标题 / 加粗开头的独立行 / 空行之后的新段
        const isHeading = /^#{1,6}\s/.test(line) || /^\*\*[^*]{1,40}\*\*/.test(line);
        if (isHeading || current === undefined) {
            if (current !== undefined) {
                chunks.push({ label: current.label, text: current.lines.join('\n') });
            }
            current = { label: line.replace(/^#+\s*/, '').slice(0, 40) || '(开头)', lines: [line] };
            continue;
        }
        current.lines.push(line);
    }
    if (current !== undefined) chunks.push({ label: current.label, text: current.lines.join('\n') });
    return chunks.map((chunk) => ({
        label: chunk.label,
        bytes: Buffer.byteLength(chunk.text, 'utf8'),
        hash: hash(chunk.text),
    }));
}

/**
 * 摘要用的脱敏副本：`file` part 的 `data` 可能是几 MB 的 base64 / Uint8Array，
 * 对摘要没有价值，却会让 JSON.stringify / hash 在热路径上把图片再复制一遍。
 * 只留长度标记，形状与 role/parts 不变。
 */
function digestable(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(digestable);
    if (value === null || typeof value !== 'object') return value;
    const record = value as Record<string, unknown>;
    if (record['type'] === 'file' && 'data' in record) {
        const data = record['data'];
        const size =
            data instanceof Uint8Array
                ? data.byteLength
                : typeof data === 'string'
                  ? Buffer.byteLength(data, 'utf8')
                  : undefined;
        return { ...record, data: `[binary ${size === undefined ? '?' : String(size)} bytes omitted]` };
    }
    // OpenAI-compatible 会先把 file 转成 image_url data URL；这层也要脱敏。
    if (record['type'] === 'image_url' && 'image_url' in record) {
        return { ...record, image_url: '[data-url omitted]' };
    }
    if (typeof record['image_url'] === 'string' && record['image_url'].startsWith('data:')) {
        return { ...record, image_url: '[data-url omitted]' };
    }
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(record)) {
        out[key] =
            key === 'url' && typeof item === 'string' && item.startsWith('data:')
                ? '[data-url omitted]'
                : digestable(item);
    }
    return out;
}

/**
 * 一个工具定义的名字（观测用）。
 *
 * **必须认 wire 形**：`@ai-sdk/openai-compatible` 发出去的是
 * `{ type: 'function', function: { name, description, parameters } }`，名字在 `function.name` 上 ——
 * 只读顶层 `name` 会全线退回下标（实测 2026-12-07：工具清单显示成 `[0]` `[1]`，看不到是谁在花字节）。
 * 内部形（`{ name, description }`）留着兼容；两样都没有才退回下标，至少能看出「这里有个工具」。
 */
function toolNameOf(tool: unknown, index: number): string {
    const record = typeof tool === 'object' && tool !== null ? (tool as Record<string, unknown>) : undefined;
    const fn = record?.['function'];
    const fnName = typeof fn === 'object' && fn !== null ? (fn as Record<string, unknown>)['name'] : undefined;
    if (typeof fnName === 'string' && fnName !== '') return fnName;
    const name = record?.['name'];
    if (typeof name === 'string' && name !== '') return name;
    return `[${String(index)}]`;
}

export interface RequestDigestInput {
    readonly system?: string | undefined;
    readonly messages: readonly unknown[];
    readonly tools?: unknown;
    readonly at?: number;
    readonly turnId?: string;
    readonly botId?: string;
    readonly modelKey?: string;
}

/**
 * 把「即将发出去的请求」算成一份摘要。
 *
 * 调用点必须放在**所有改写之后**（`ensureReasoningReplay` 会补 reasoning_content），
 * 否则记的是改写前的样子 —— 而那恰好不是上游收到的。
 */
export interface DigestRequestOptions {
    /** 本地存全文（缺省关：纯计算场景不该被正文拖累） */
    readonly fullText?: boolean;
    /** 单条记录的全文本地上限（字节，缺省 1 MB）；超了先保 system、再保消息、最后工具 */
    readonly fullTextMaxBytes?: number;
}

export function digestRequest(input: RequestDigestInput, options: DigestRequestOptions = {}): RequestRecord {
    const segments: RequestSegmentDigest[] = [];

    if (input.system !== undefined && input.system !== '') {
        segments.push({
            kind: 'system',
            bytes: Buffer.byteLength(input.system, 'utf8'),
            hash: hash(input.system),
            systemChunks: chunksOfSystem(input.system),
        });
    }

    if (input.tools !== undefined && input.tools !== null) {
        const { bytes, text } = bytesOf(input.tools);
        const list: { name: string; bytes: number; hash: string }[] = [];
        // 三种形状都要兜住：`{ name: {...definition} }`（内部形）、`{type:'function', function:{name}}`（wire 形）、数组
        const entries: [string, unknown][] = Array.isArray(input.tools)
            ? (input.tools as unknown[]).map((tool, i) => [toolNameOf(tool, i), tool])
            : Object.entries(input.tools as Record<string, unknown>);
        for (const [name, def] of entries) {
            const d = bytesOf(def);
            list.push({ name, bytes: d.bytes, hash: hash(d.text) });
        }
        list.sort((a, b) => b.bytes - a.bytes);
        segments.push({ kind: 'tools', bytes, hash: hash(text), tools: list });
    }

    const messages = input.messages.map(digestable);
    const digests: RequestMessageDigest[] = messages.map((message) => {
        const m = message as { role?: string; content?: unknown } | null;
        const content = m?.content;
        const { bytes, text } = bytesOf(content ?? message);
        const parts = Array.isArray(content) ? content.length : undefined;
        return {
            role: typeof m?.role === 'string' ? m.role : '(unknown)',
            bytes,
            hash: hash(text),
            preview: previewOf(content ?? message),
            ...(parts === undefined ? {} : { parts }),
        };
    });
    const messagesText = JSON.stringify(messages) ?? '';
    segments.push({
        kind: 'messages',
        bytes: Buffer.byteLength(messagesText, 'utf8'),
        hash: hash(messagesText),
        messages: digests,
    });

    const record: RequestRecord = {
        at: input.at ?? Date.now(),
        ...(input.turnId === undefined ? {} : { turnId: input.turnId }),
        ...(input.botId === undefined ? {} : { botId: input.botId }),
        ...(input.modelKey === undefined ? {} : { modelKey: input.modelKey }),
        segments,
        bytes: segments.reduce((sum, segment) => sum + segment.bytes, 0),
    };
    if (options.fullText !== true) return record;

    // 预算分配：system 先（对账靠它），再消息，最后工具。装不下的那一段**不存**并写清原因 ——
    // 半截正文比没有更坏：它会让「逐字对账」报假的不一致。
    let budget = options.fullTextMaxBytes ?? 1024 * 1024;
    const take = (value: unknown): unknown => {
        if (value === undefined || value === null) return undefined;
        const text = typeof value === 'string' ? value : (JSON.stringify(value) ?? '');
        const size = Buffer.byteLength(text, 'utf8');
        if (size > budget) return undefined;
        budget -= size;
        return typeof value === 'string' ? value : JSON.parse(text);
    };
    const systemText = typeof input.system === 'string' && input.system !== '' ? input.system : undefined;
    const keptSystem = typeof take(systemText) === 'string' ? systemText : undefined;
    const keptMessages = take(input.messages);
    const keptTools = take(input.tools);
    const omitted: string[] = [];
    if (input.system !== undefined && input.system !== '' && keptSystem === undefined) omitted.push('system');
    if (keptMessages === undefined) omitted.push('messages');
    if (input.tools !== undefined && input.tools !== null && keptTools === undefined) omitted.push('tools');
    return {
        ...record,
        fullText: {
            ...(keptSystem === undefined ? {} : { system: keptSystem }),
            ...(keptMessages === undefined ? {} : { messages: keptMessages }),
            ...(keptTools === undefined ? {} : { tools: keptTools }),
        },
        ...(omitted.length === 0
            ? {}
            : {
                  fullTextNote: `全文没存全（本地上限 ${String(Math.round((options.fullTextMaxBytes ?? 1024 * 1024) / 1024))} KB）：缺 ${omitted.join(' / ')}`,
              }),
    };
}

/**
 * 两次请求的差异（u144）：人说「表现出系统和 user 消息内的变更」，答案在这里。
 *
 * 三档：
 *   · `same`     —— 这一段指纹相同，完全没变（最常见：system 一般不变）
 *   · `changed`  —— 变了，且能指出子项（哪条消息 / 哪个工具 / 哪节 system）
 *   · `added` / `removed` —— 段本身出现或消失（如这次没带 tools）
 */
export type SegmentDiff =
    | { readonly kind: 'same'; readonly segment: RequestSegmentDigest['kind']; readonly bytes: number }
    | {
          readonly kind: 'changed';
          readonly segment: RequestSegmentDigest['kind'];
          readonly bytes: number;
          readonly deltaBytes: number;
          /** 子项变化：消息按 `role#index` 对齐，system 按 label，工具按 name */
          readonly items: readonly {
              readonly label: string;
              readonly change: 'added' | 'removed' | 'modified';
              readonly deltaBytes: number;
              readonly preview?: string;
          }[];
      }
    | { readonly kind: 'added' | 'removed'; readonly segment: RequestSegmentDigest['kind']; readonly bytes: number };

function itemsOf(segment: RequestSegmentDigest): { label: string; hash: string; bytes: number; preview?: string }[] {
    if (segment.messages !== undefined) {
        // 消息按位置对齐：多步轮次里消息**只追加**，位置对齐是最省的比对方式
        return segment.messages.map((m, i) => ({
            label: `${m.role}#${String(i)}`,
            hash: m.hash,
            bytes: m.bytes,
            preview: m.preview,
        }));
    }
    if (segment.tools !== undefined) {
        return segment.tools.map((t) => ({ label: t.name, hash: t.hash, bytes: t.bytes }));
    }
    if (segment.systemChunks !== undefined) {
        return segment.systemChunks.map((c) => ({ label: c.label, hash: c.hash, bytes: c.bytes }));
    }
    return [];
}

/** 比两次请求：返回每段的变化（顺序与 `segments` 一致） */
export function diffRequests(prev: RequestRecord, next: RequestRecord): SegmentDiff[] {
    const kinds: RequestSegmentDigest['kind'][] = ['system', 'tools', 'messages'];
    const byKind = (record: RequestRecord, kind: RequestSegmentDigest['kind']): RequestSegmentDigest | undefined =>
        record.segments.find((s) => s.kind === kind);
    return kinds.map((kind) => {
        const a = byKind(prev, kind);
        const b = byKind(next, kind);
        if (a === undefined && b === undefined) {
            return { kind: 'same' as const, segment: kind, bytes: 0 };
        }
        if (a === undefined && b !== undefined) {
            return { kind: 'added' as const, segment: kind, bytes: b.bytes };
        }
        if (a !== undefined && b === undefined) {
            return { kind: 'removed' as const, segment: kind, bytes: a.bytes };
        }
        if (a!.hash === b!.hash) {
            return { kind: 'same' as const, segment: kind, bytes: b!.bytes };
        }
        const before = itemsOf(a!);
        const after = itemsOf(b!);
        const items: {
            label: string;
            change: 'added' | 'removed' | 'modified';
            deltaBytes: number;
            preview?: string;
        }[] = [];
        const max = Math.max(before.length, after.length);
        for (let i = 0; i < max; i += 1) {
            const x = before[i];
            const y = after[i];
            if (x === undefined && y !== undefined) {
                items.push({
                    label: y.label,
                    change: 'added',
                    deltaBytes: y.bytes,
                    ...(y.preview === undefined ? {} : { preview: y.preview }),
                });
            } else if (x !== undefined && y === undefined) {
                items.push({ label: x.label, change: 'removed', deltaBytes: -x.bytes });
            } else if (x !== undefined && y !== undefined && x.hash !== y.hash) {
                items.push({
                    label: y.label,
                    change: 'modified',
                    deltaBytes: y.bytes - x.bytes,
                    ...(y.preview === undefined ? {} : { preview: y.preview }),
                });
            }
        }
        return {
            kind: 'changed' as const,
            segment: kind,
            bytes: b!.bytes,
            deltaBytes: b!.bytes - a!.bytes,
            items,
        };
    });
}
