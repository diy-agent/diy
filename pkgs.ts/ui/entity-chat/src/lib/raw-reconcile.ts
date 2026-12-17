// raw-reconcile.ts —— 「界面上显示的 system，和真正发出去的是不是同一份」（u49）。
//
// 为什么值得单独成模块：这不是渲染细节，是**这台视图的唯一可信度判据**。
// 本机那份来自我们自己的记录（会话日志 / span），原件来自上游收到的字节；
// 两者一旦不同，人看到的就不是「实际发了什么」。所以判定要能单测，不埋在 JSX 里。
//
// 三种「不同」必须分开说，混成一句「不一致」等于没说：
//   · truncated —— 本机那份是**被预算截断的**（span 上 `gen_ai.system_instructions` 每请求 4KB 级），
//     不是另一段文本。这时以原件为准，别亮红灯喊「对不上」。
//   · differ    —— 两边都是全文但内容不同：这才是真问题（记录的与实际发的不一致）。
//   · no-local  —— 本机根本没存正文：无从对账，不许假装对过。

/** 从原始请求体（JSON 文本）里取出能对账的那三件事 */
export interface RawShape {
    readonly system?: string;
    readonly messages: number;
    readonly tools: number;
}

/** 解析原件；不是 JSON（比如网关包了一层）就返回 undefined —— 界面照原话说「解不出结构」 */
export function shapeOfRawBody(body: string): RawShape | undefined {
    try {
        const parsed = JSON.parse(body) as {
            system?: unknown;
            messages?: { role?: string; content?: unknown }[];
            tools?: unknown[];
        };
        // 两种形状都要认：
        //   · 真·OpenAI 请求体 —— system 在 `messages[0]`（role=system）；
        //   · 内容仓重组出来的（`traces-read.stepOf`）—— system 被拆成顶层 `system` 字段，
        //     不在 messages 里。只认前者会把「有 system」误报成「请求里没有 system」。
        const topLevel = typeof parsed.system === 'string' ? parsed.system : undefined;
        const message = parsed.messages?.find((item) => item.role === 'system');
        const content = message?.content;
        const system = topLevel ?? (typeof content === 'string' ? content : undefined);
        return {
            ...(system === undefined ? {} : { system }),
            messages: parsed.messages?.length ?? 0,
            tools: parsed.tools?.length ?? 0,
        };
    } catch {
        return undefined;
    }
}

/** 两段文本第一处不同的行号（1 起）；完全一致返回 0 */
export function firstDiffLine(left: string, right: string): number {
    const a = left.split('\n');
    const b = right.split('\n');
    const max = Math.max(a.length, b.length);
    for (let i = 0; i < max; i += 1) if (a[i] !== b[i]) return i + 1;
    return 0;
}

export type SystemVerdict =
    | { readonly kind: 'same'; readonly bytes: number; readonly lines: number }
    | {
          readonly kind: 'truncated';
          readonly localBytes: number;
          readonly localLines: number;
          readonly rawBytes: number;
          readonly rawLines: number;
      }
    | { readonly kind: 'differ'; readonly localBytes: number; readonly rawBytes: number; readonly firstLine: number }
    | { readonly kind: 'no-local' }
    | { readonly kind: 'no-raw'; readonly localBytes: number };

/** UTF-8 真字节（浏览器里没有 `Buffer`；与后端 `Buffer.byteLength` 同口径） */
export function bytesOf(text: string): number {
    return new TextEncoder().encode(text).length;
}

function linesOf(text: string): number {
    return text.split('\n').length;
}

/**
 * 判一次对账。
 *
 * @param rawSystem 原件里那条 system 消息的正文（没有 system 消息 = undefined）
 * @param localSystem 本机记录里那份（没存正文 = undefined / 空串）
 */
export function reconcileSystem(rawSystem: string | undefined, localSystem: string | undefined): SystemVerdict {
    if (localSystem === undefined || localSystem === '') return { kind: 'no-local' };
    const localBytes = bytesOf(localSystem);
    if (rawSystem === undefined) return { kind: 'no-raw', localBytes };
    const rawBytes = bytesOf(rawSystem);
    if (rawSystem === localSystem) return { kind: 'same', bytes: rawBytes, lines: linesOf(rawSystem) };
    if (rawBytes > localBytes) {
        return {
            kind: 'truncated',
            localBytes,
            localLines: linesOf(localSystem),
            rawBytes,
            rawLines: linesOf(rawSystem),
        };
    }
    return { kind: 'differ', localBytes, rawBytes, firstLine: firstDiffLine(localSystem, rawSystem) };
}
