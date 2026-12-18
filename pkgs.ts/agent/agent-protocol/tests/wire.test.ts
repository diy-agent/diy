// wire.test.ts —— agent-protocol 的 wire 契约：版本号、NDJSON 往返、坏行不静默。

import { describe, expect, it } from 'vitest';

import {
    AGENT_PROTOCOL_VERSION,
    decodeNdjson,
    encodeNdjson,
    type AgentCommand,
    type AgentEvent,
    type AgentSnapshot,
} from '@diy-agent/agent-protocol';

describe('agent-protocol', () => {
    it('版本号是正整数', () => {
        expect(Number.isInteger(AGENT_PROTOCOL_VERSION)).toBe(true);
        expect(AGENT_PROTOCOL_VERSION).toBeGreaterThan(0);
    });

    it('AgentEvent 的 NDJSON 往返（一行一个事件）', () => {
        const events: AgentEvent[] = [
            { type: 'run.started', runId: 'r1', at: 1000 },
            { type: 'text.delta', runId: 'r1', delta: '你好' },
            { type: 'tool.call', runId: 'r1', callId: 'c1', name: 'lookup', input: { q: 'x' } },
            { type: 'tool.result', runId: 'r1', callId: 'c1', output: { value: 42 } },
            { type: 'run.finished', runId: 'r1', reason: 'done', usage: { inputTokens: 10, outputTokens: 5 } },
            { type: 'model.changed', model: { modelKey: 'acc@p/m', reasoningEffort: 'high' } },
            { type: 'skill.loaded', name: 'demo', skill: { name: 'demo', desc: '演示技能', content: '正文' } },
            { type: 'context.changed', context: { vars: { cwd: { path: '/tmp' } }, mounts: { 'skill:demo': {} } } },
        ];
        const text = events.map(encodeNdjson).join('');
        expect(text.split('\n').filter((line) => line !== '')).toHaveLength(events.length);
        const back = text
            .split('\n')
            .map(decodeNdjson)
            .filter((event): event is AgentEvent => event !== undefined);
        expect(back).toEqual(events);
    });

    it('空行 = undefined；缺 type 的行抛错（不静默吞）', () => {
        expect(decodeNdjson('')).toBeUndefined();
        expect(decodeNdjson('   ')).toBeUndefined();
        expect(() => decodeNdjson('{"delta":"x"}')).toThrow(/缺 type/);
        expect(() => decodeNdjson('null')).toThrow(/缺 type/);
    });

    it('命令 / 快照 / 条目形状可序列化（通用子集，域字段挂 data）', () => {
        const command: AgentCommand = { type: 'user.message', text: '在吗', attachments: [{ id: 'a1', mime: 'image/png' }] };
        expect(JSON.parse(JSON.stringify(command))).toEqual(command);

        const commandModel: AgentCommand = { type: 'model.set', modelKey: 'acc@p/m', reasoningEffort: 'high' };
        expect(JSON.parse(JSON.stringify(commandModel))).toEqual(commandModel);
        const skillCmd: AgentCommand = { type: 'skill.load', name: 'demo' };
        expect(JSON.parse(JSON.stringify(skillCmd))).toEqual(skillCmd);

        const snapshot: AgentSnapshot = {
            threadId: 'demo',
            seq: 3,
            items: [{ id: 'u-1', seq: 1, at: 1000, type: 'chat', author: { id: 'human:me', name: '我', role: 'human' }, text: '在吗' }],
            running: false,
            state: { city: 'NYC' },
            model: {
                modelKey: 'acc@p/m',
                reasoningEffort: 'high',
                options: [{ modelKey: 'acc@p/m', provider: 'p', account: 'acc', model: 'm', efforts: ['low', 'high'] }],
            },
            skills: [{ name: 'demo', desc: '演示技能', source: 'custom' }],
            context: { vars: { cwd: { path: '/tmp' } } },
        };
        expect(JSON.parse(JSON.stringify(snapshot))).toEqual(snapshot);
    });
});
