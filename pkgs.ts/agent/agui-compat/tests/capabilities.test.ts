// capabilities.test.ts —— AG-UI 能力声明（agui.capabilities）与实现的**一致性回归**：
// 声明说支持的东西要真的支持（命令表 ↔ forwardedProps.command 解析；CUSTOM 表 ↔ 投影实际产出）。
import { describe, expect, it } from 'vitest';

import type { AgentEvent } from '@diy-agent/agent-protocol';

import {
    AGUI_CAPABILITIES,
    AGUI_EXTENSIONS_VERSION,
    AGUI_PROTOCOL_VERSION,
    createAguiProjector,
    parseRunAgentInput,
    type AguiEvent,
} from '../src/index';

const THREAD = 'default/caps';

describe('AGUI_CAPABILITIES', () => {
    it('骨架：protocolVersion = 1.0、extensionsVersion = 1、方法四件套（run/snapshot/replay/capabilities）', () => {
        expect(AGUI_CAPABILITIES.protocolVersion).toBe(AGUI_PROTOCOL_VERSION);
        expect(AGUI_PROTOCOL_VERSION).toBe('1.0');
        expect(AGUI_CAPABILITIES.extensionsVersion).toBe(AGUI_EXTENSIONS_VERSION);
        expect(AGUI_CAPABILITIES.methods.map((method) => method.name)).toEqual([
            'run',
            'snapshot',
            'replay',
            'capabilities',
        ]);
        expect(AGUI_CAPABILITIES.unsupported).toContain('resume');
        expect(AGUI_CAPABILITIES.unsupported).toContain('interrupt');
    });

    it('commands 表 ↔ forwardedProps.command 解析：每个声明都收，user.message 不在表里也拒', () => {
        const payloads: Record<string, Record<string, unknown>> = {
            'run.cancel': { type: 'run.cancel' },
            'ask.answer': { type: 'ask.answer', askId: 'a1', answer: {} },
            compact: { type: 'compact', keepTurns: 1 },
            'model.set': { type: 'model.set', modelKey: 'm2' },
            'skill.load': { type: 'skill.load', name: 'demo' },
            'state.patch': { type: 'state.patch', patch: { k: 1 } },
        };
        for (const type of AGUI_CAPABILITIES.commands) {
            const payload = payloads[type];
            expect(payload, `能力表声明了 ${type} 但没在测试里覆盖`).toBeDefined();
            const parsed = parseRunAgentInput({
                threadId: THREAD,
                runId: 'r1',
                messages: [],
                forwardedProps: { command: payload },
            });
            expect(parsed.ok, type).toBe(true);
        }
        expect(AGUI_CAPABILITIES.commands).not.toContain('user.message');
        expect(
            parseRunAgentInput({
                threadId: THREAD,
                runId: 'r1',
                messages: [],
                forwardedProps: { command: { type: 'user.message', text: 'x' } },
            }).ok,
        ).toBe(false);
    });

    it('events.custom 表 ↔ 投影实际产出（每种 diy 事件都试一遍：CUSTOM 名集合恰好等于声明）', () => {
        const events: AgentEvent[] = [
            { type: 'run.started', runId: 'r1', at: 1 },
            {
                type: 'ask',
                runId: 'r1',
                ask: { id: 'ask-1', questions: [] } as never,
            },
            { type: 'notice', kind: 'compacted', text: 'x' },
            { type: 'progress', awaiting: 'model-stream', idleMs: 1, alive: true },
            { type: 'turn.usage', runId: 'r1', usage: { inputTokens: 1, outputTokens: 1 } },
            { type: 'context.usage', runId: 'r1', tokens: 10 },
            { type: 'model.changed', model: { modelKey: 'm' } },
            { type: 'skill.loaded', name: 'demo' },
            { type: 'context.changed', context: {} },
            { type: 'item', item: { id: 's1', at: 1, type: 'step', text: 'step' } },
            { type: 'future.unknown', runId: 'r1' } as unknown as AgentEvent, // default → CUSTOM diy.event
            { type: 'run.finished', runId: 'r1', reason: 'done' },
        ];
        const projector = createAguiProjector({ threadId: THREAD, runId: 'r1', now: () => 1 });
        const names = new Set<string>();
        const standard = new Set<string>();
        for (const event of events) {
            for (const out of projector.project(event) as AguiEvent[]) {
                if (out.type === 'CUSTOM') names.add(out.name);
                else standard.add(out.type);
            }
        }
        expect([...names].sort()).toEqual([...AGUI_CAPABILITIES.events.custom].sort());
        for (const type of standard) expect(AGUI_CAPABILITIES.events.standard, type).toContain(type);
    });
});
