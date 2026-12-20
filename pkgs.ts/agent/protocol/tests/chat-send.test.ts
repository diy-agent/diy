// chat-send.test.ts —— `chat.send` 的**必传来源**（2026-12-20）：source 没有缺省值。
//
// 为什么钉住：以前 `chat.chat` 把作者写死成 human，bot 的 run_code 也能调它 —— 于是
// 「bot 假扮人发消息 / 发 `/loop:`」在数据层看不出。`chat.send` 把来源变成必传字段，
// 漏传或传 system 直接在协议层拒掉（不回退成「人说的」）。
import { describe, expect, it } from 'vitest';

import { _flattenRouter } from '@diy-agent/rpc';

import { diy2Api } from '../src/api';

function chatSendInputSchema() {
    const entry = Object.entries(_flattenRouter(diy2Api)).find(([path]) => path === 'chat.send' || path.endsWith('.chat.send'));
    if (entry === undefined) throw new Error('契约里找不到 chat.send');
    return entry[1].inputSchema;
}

describe('chat.send 契约', () => {
    it('source 必传、没有缺省值（漏传直接拒）', () => {
        const schema = chatSendInputSchema();
        expect(schema.safeParse({ chatId: 'c1', text: 'hi' }).success).toBe(false);
    });

    it('human / bot 两种来源都收；system 等非发言者来源拒掉', () => {
        const schema = chatSendInputSchema();
        expect(
            schema.safeParse({
                chatId: 'c1',
                text: 'hi',
                source: { kind: 'human', id: 'human:我', via: 'ui' },
            }).success,
        ).toBe(true);
        expect(
            schema.safeParse({ chatId: 'c1', text: 'hi', source: { kind: 'bot', botId: 'b1' } }).success,
        ).toBe(true);
        expect(
            schema.safeParse({ chatId: 'c1', text: 'hi', source: { kind: 'system', id: 's1' } }).success,
        ).toBe(false);
    });

    it('旧的两个入口不在契约里（chat.chat / chat.post 已合并进 chat.send）', () => {
        const paths = Object.keys(_flattenRouter(diy2Api));
        expect(paths.some((path) => path.endsWith('chat.chat') || path.endsWith('chat.post'))).toBe(false);
        expect(paths.some((path) => path.endsWith('chat.send'))).toBe(true);
    });
});
