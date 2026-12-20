// history-text.ts —— 历史检索的**纯文本抽取**（写路径生成 search_text、回填、搜索片段共用）。
//
// 为什么单独一份：以前 `sessionHistory` 的 `q` 是 LIKE 打在 `message` 原始 JSON 上 ——
// 搜 `user` 会命中所有带 `"role":"user"` 的行；含引号 / 换行的原话搜不到。
// RFC v2 口径：搜索只匹配**抽取后的可读文本**（chat 正文 / notice 文本 / 工具名+参数摘要+输出预览 /
// reasoning / assistant 文本 / 会话消息），不匹配 JSON 字段名。
//
// 索引文本有上限（默认 2000 字符）：工具输出可能几十 KB~MB，全量进 FTS 会膨胀；
// 只索引前段（足够定位），完整原文仍走 `history.get`（逐段续读）。

/** 进索引的文本上限（字符） */
export const SEARCH_TEXT_CAP = 2000;

function asRecord(value: unknown): Record<string, unknown> {
    return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

function str(value: unknown): string {
    return typeof value === 'string' ? value : '';
}

function safeJson(value: unknown): string {
    try {
        return typeof value === 'string' ? value : JSON.stringify(value ?? '');
    } catch {
        return '';
    }
}

export function capSearchText(text: string): string {
    const flat = text.replaceAll('\u0000', ' ').trim();
    if (flat.length <= SEARCH_TEXT_CAP) return flat;
    return `${flat.slice(0, SEARCH_TEXT_CAP)}…`;
}

/** 工具条目的输出正文（库内 `result` 或外置 `output.preview` 的头段） */
export function toolOutputPreview(data: Record<string, unknown>): string {
    const result = data['result'];
    if (typeof result === 'string') return result;
    if (result !== undefined && result !== null) return safeJson(result);
    const output = asRecord(data['output']);
    const preview = asRecord(output['preview']);
    if (typeof preview['head'] === 'string') return preview['head'];
    return '';
}

/** 一条房间条目（`chat_entries.item`）→ 可读正文；`forIndex` 时截到 SEARCH_TEXT_CAP、更保守取预览 */
export function extractItemText(item: unknown, forIndex = false): string {
    const obj = asRecord(item);
    const type = str(obj['type']);
    const data = asRecord(obj['data']);
    if (type === 'chat' || type === 'notice' || type === 'reasoning') {
        const text = str(data['text']);
        const extra = type === 'notice' ? str(data['summary']) : '';
        return forIndex ? capSearchText(extra === '' ? text : `${text}\n${extra}`) : text === '' ? extra : text;
    }
    if (type === 'tool') {
        const name = str(data['name']);
        const args = data['args'] === undefined ? '' : safeJson(data['args']).slice(0, forIndex ? 200 : 2000);
        const preview = toolOutputPreview(data);
        const body = preview.slice(0, forIndex ? 800 : preview.length);
        const joined = `[工具 ${name}] ${args}\n${body}`.trim();
        return forIndex ? capSearchText(joined) : joined;
    }
    if (type === 'error') {
        const text = str(data['text']) || str(data['message']) || safeJson(data);
        return forIndex ? capSearchText(text) : text;
    }
    const fallback = safeJson(data);
    return forIndex ? capSearchText(fallback) : fallback;
}

/** 一条会话消息（`agent_session_messages.message` JSON）→ 可读正文（同 sessionMessageText 口径） */
export function extractSessionText(message: unknown, forIndex = false): string {
    if (typeof message === 'string') return forIndex ? capSearchText(message) : message;
    const obj = asRecord(message);
    const content = obj['content'];
    if (typeof content === 'string') return forIndex ? capSearchText(content) : content;
    if (!Array.isArray(content)) return '';
    const out: string[] = [];
    for (const raw of content) {
        if (raw === null || typeof raw !== 'object') continue;
        const part = raw as Record<string, unknown>;
        const kind = str(part['type']);
        if ((kind === 'text' || kind === 'reasoning') && typeof part['text'] === 'string') {
            out.push(part['text']);
        } else if (kind === 'tool-call') {
            const name = str(part['toolName']) || 'tool';
            const args = part['args'] === undefined && part['input'] === undefined
                ? ''
                : safeJson(part['args'] ?? part['input']).slice(0, forIndex ? 200 : 2000);
            out.push(`→ ${name} ${args}`.trim());
        } else if (kind === 'tool-result') {
            const output = asRecord(part['output']);
            let value = '';
            if (str(output['type']) === 'text' && typeof output['value'] === 'string') value = output['value'];
            else if (str(output['type']) === 'content' && Array.isArray(output['value'])) {
                value = (output['value'] as unknown[])
                    .map((block) => str(asRecord(block)['text']))
                    .join('\n');
            } else if (output['value'] !== undefined) value = safeJson(output['value']);
            const name = str(part['toolName']) || 'tool';
            out.push(`[${name}] ${value}`);
        }
    }
    const joined = out.join('\n');
    return forIndex ? capSearchText(joined) : joined;
}

/** 会话消息的 role（user / assistant / tool / ''） */
export function sessionMessageRole(message: unknown): string {
    const obj = asRecord(message);
    return str(obj['role']);
}
