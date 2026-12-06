// context-guard.test.ts —— 轮内水位的三条边界。
//
// 这里锁的是**判据**，不是「别的代码会不会调它」：
//   · 没超水位 ⇒ 一个字节都不改（砸前缀缓存是真实成本）；
//   · 超了 ⇒ 只折最早的**工具输出**，toolCallId / 配对 / 消息顺序全保留；
//   · 窗口未知 ⇒ 不猜（与压缩判据同一条规矩：猜窗口只会更糟）。

import { describe, expect, it } from 'vitest';

import type { ModelMessage } from 'ai';

import { estimateMessagesTokens, guardMessages } from '../src/context-guard';

const big = (chars: number): string => 'x'.repeat(chars);

/** 一条 assistant 工具调用 + 它的结果（结构照 AI SDK 的形状，toolCallId 必须能对上） */
function toolPair(id: string, chars: number): ModelMessage[] {
    return [
        {
            role: 'assistant',
            content: [{ type: 'tool-call', toolCallId: id, toolName: 'bash', input: { command: 'ls' } }],
        },
        {
            role: 'tool',
            content: [
                {
                    type: 'tool-result',
                    toolCallId: id,
                    toolName: 'bash',
                    output: { type: 'text', value: big(chars) },
                },
            ],
        },
    ];
}

describe('guardMessages', () => {
    it('没超水位 ⇒ null（不改任何字节）', () => {
        const messages: ModelMessage[] = [{ role: 'user', content: '你好' }, ...toolPair('t1', 4_000)];
        expect(guardMessages(messages, { windowTokens: 1_000_000 })).toBeNull();
    });

    it('窗口未知 ⇒ null（不猜窗口）', () => {
        const messages = toolPair('t1', 400_000);
        expect(guardMessages(messages, { windowTokens: 0 })).toBeNull();
    });

    it('超水位 ⇒ 只折工具输出，toolCallId 与消息条数不变', () => {
        const messages: ModelMessage[] = [{ role: 'user', content: '开始' }, ...toolPair('t1', 400_000)];
        const guard = guardMessages(messages, { windowTokens: 100_000 });
        expect(guard).not.toBeNull();
        expect(guard!.collapsed).toBe(1);
        expect(guard!.after).toBeLessThan(guard!.before);
        // 结构原样：条数、角色、toolCallId、toolName 都不许动
        expect(guard!.messages).toHaveLength(messages.length);
        const folded = guard!.messages[2] as { content: Array<Record<string, unknown>> };
        expect(folded.content[0]!['toolCallId']).toBe('t1');
        expect(folded.content[0]!['toolName']).toBe('bash');
        const output = folded.content[0]!['output'] as { type: string; value: string };
        expect(output.type).toBe('text');
        expect(output.value).toContain('已折叠');
        // 原数组没被就地改（只影响这一次请求）
        const original = messages[2] as { content: Array<{ output: { value: string } }> };
        expect(original.content[0]!.output.value).toHaveLength(400_000);
    });

    it('越早的工具输出越先被折（后面的步骤还在用最近的）', () => {
        const messages: ModelMessage[] = [...toolPair('t1', 300_000), ...toolPair('t2', 300_000)];
        const guard = guardMessages(messages, { windowTokens: 100_000 });
        expect(guard).not.toBeNull();
        const first = (guard!.messages[1] as { content: Array<{ output: { value: string } }> }).content[0]!;
        expect(first.output.value).toContain('已折叠');
    });

    it('system + tools 也算进水位（diy1 预检的三段之和）', () => {
        const messages: ModelMessage[] = [{ role: 'user', content: '开始' }, ...toolPair('t1', 20_000)];
        // 只看 messages 时在线下（2 万字符 ≈ 5k token，窗口 10 万的触发线是 8.4 万）
        expect(guardMessages(messages, { windowTokens: 100_000 })).toBeNull();
        // 把 8 万的 system 算进来就超线了
        expect(guardMessages(messages, { windowTokens: 100_000, fixedTokens: 80_000 })).not.toBeNull();
    });

    it('小输出不折（折了只是噪音）', () => {
        const messages: ModelMessage[] = [
            { role: 'user', content: '开始' },
            ...toolPair('t1', 300),
            ...toolPair('t2', 300),
        ];
        // 窗口足够小让估算超线，但没有一条够 MIN_COLLAPSIBLE_CHARS
        expect(guardMessages(messages, { windowTokens: 10 })).toBeNull();
    });

    it('估算口径与压缩判据同源（CJK 1 字 1 token）', () => {
        expect(estimateMessagesTokens([{ role: 'user', content: '中文中文' }])).toBeGreaterThanOrEqual(4);
    });
});

// ── 图片：`view_image` 的结果是 `{type:'content', value:[text, file]}` ──────────
//
// 2026-12-06 实证（fl-01a24bb7）：一张 2.8 MB 截图的 file 块在 `foldToolOutputs` 里被
// `output.type !== 'text'` 挡掉 ⇒ 一条都折不动 ⇒ 整份原样发 ⇒ 上游 400
// `context_length_exceeded`。这组用例锁的就是「图片必须折得动」。

function imagePair(id: string, bytes: number): ModelMessage[] {
    return [
        {
            role: 'assistant',
            content: [{ type: 'tool-call', toolCallId: id, toolName: 'view_image', input: { path: '/tmp/a.png' } }],
        },
        {
            role: 'tool',
            content: [
                {
                    type: 'tool-result',
                    toolCallId: id,
                    toolName: 'view_image',
                    output: {
                        type: 'content',
                        value: [
                            { type: 'text', text: '看一眼这张图：a.png' },
                            {
                                type: 'file',
                                mediaType: 'image/png',
                                data: { type: 'data', data: new Uint8Array(bytes) },
                            },
                        ],
                    },
                },
            ],
        },
    ] as unknown as ModelMessage[];
}

describe('guardMessages —— 图片（view_image 的 content 型输出）', () => {
    it('超线 ⇒ 图片块折成一行说明，toolCallId 与文本块保留', () => {
        // 400 KB 就够：窗口 10 万的触发线是 8.4 万 token，而 400 KB 的字节序列化后
        // 约 200 万字符 ≈ 50 万 token，稳稳超线（用 2.8 MB 会在全量并发跑时撑爆 worker 内存）
        const messages = imagePair('img1', 400_000);
        const guard = guardMessages(messages, { windowTokens: 100_000 });
        expect(guard).not.toBeNull();
        expect(guard!.collapsed).toBe(1);
        const part = (guard!.messages[1] as { content: Array<Record<string, unknown>> }).content[0]!;
        expect(part['toolCallId']).toBe('img1');
        expect(part['toolName']).toBe('view_image');
        const output = part['output'] as { type: string; value: Array<{ type: string; text?: string }> };
        expect(output.type).toBe('content');
        // 文本块留着（它才是「这张图是什么」），file 块换成说明
        expect(output.value[0]!.type).toBe('text');
        expect(output.value[0]!.text).toContain('看一眼');
        expect(output.value[1]!.type).toBe('text');
        expect(output.value[1]!.text).toContain('已经在这个步骤里看过');
        // 估算真的掉下来了（不是「折了但 after 没变」）
        expect(guard!.after).toBeLessThan(guard!.before / 2);
    });

    it('折完之后按新的估算再量，不会把 after 算成没降', () => {
        const guard = guardMessages(imagePair('img1', 400_000), { windowTokens: 100_000 });
        expect(guard).not.toBeNull();
        // after 必须等于「折完那份消息」自己的估算（口径与 estimateMessagesTokens 同一个）
        expect(guard!.after).toBe(estimateMessagesTokens(guard!.messages));
    });
});
