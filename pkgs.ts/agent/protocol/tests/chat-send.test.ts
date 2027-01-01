// chat-send.test.ts —— `chat.send` 的**来源走 RPC 上下文**（2027-01-01，Work #336 u1）：
// 入参不再有 `source`；谁说的由 header 的 actor（human / bot）决定，via 表达调用面（ui / api / cli）。
//
// 为什么钉住：以前 source 是必传入参（2026-12-20）—— bot 的 run_code 也能传 human 假扮人；
// 现在身份统一走 RPC 上下文（#274 u5 起），入参 `source` 必须撤掉，且上下文必须带 via。
import { describe, expect, it } from 'vitest';

import { _flattenRouter } from '@diy-agent/rpc';

import { diyApi, diyContext } from '../src/api';

function inputSchemaOf(path: string) {
    const entry = Object.entries(_flattenRouter(diyApi)).find(
        ([key]) => key === path || key.endsWith(`.${path}`),
    );
    if (entry === undefined) throw new Error(`契约里找不到 ${path}`);
    return entry[1].inputSchema;
}

function inputKeys(path: string): string[] {
    const shape = inputSchemaOf(path).shape as Record<string, unknown>;
    return Object.keys(shape);
}

describe('chat.send 契约（来源走上下文）', () => {
    it('入参不再有 source：只收 chatId / text / attachments', () => {
        const keys = inputKeys('chat.send');
        expect(keys).not.toContain('source');
        expect(keys).toEqual(expect.arrayContaining(['chatId', 'text', 'attachments']));
        const schema = inputSchemaOf('chat.send');
        expect(schema.safeParse({ chatId: 'c1', text: 'hi' }).success).toBe(true);
    });

    it('RPC 上下文带 actor 与 via（ui / api / cli）', () => {
        const wire = new Map(diyContext.wire.map((field) => [field.name, field.schema]));
        expect(wire.has('actor')).toBe(true);
        const via = wire.get('via');
        expect(via).toBeDefined();
        expect(via?.safeParse('ui').success).toBe(true);
        expect(via?.safeParse('api').success).toBe(true);
        expect(via?.safeParse('cli').success).toBe(true);
        expect(via?.safeParse('other').success).toBe(false);
    });

    it('旧的两个入口不在契约里（chat.chat / chat.post 已合并进 chat.send）', () => {
        const paths = Object.keys(_flattenRouter(diyApi));
        expect(paths.some((path) => path.endsWith('chat.chat') || path.endsWith('chat.post'))).toBe(false);
        expect(paths.some((path) => path.endsWith('chat.send'))).toBe(true);
    });
});

describe('works.worker.assign 契约（caller 走上下文）', () => {
    it('入参不再有 callerBotId（caller 取 ctx.actor bot id）', () => {
        expect(inputKeys('works.worker.assign')).not.toContain('callerBotId');
        expect(inputKeys('works.spawn')).not.toContain('callerBotId');
    });

    it('parentBotId 仍是可选覆盖（缺省由 ctx / owner 推）', () => {
        expect(inputKeys('works.worker.assign')).toContain('parentBotId');
    });
});
