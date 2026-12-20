// command.ts —— 入站：AG-UI RunAgentInput → diy 的 AgentCommand（纯函数，无 IO）。
//
// AG-UI 一次 POST 只带 RunAgentInput（threadId / runId / messages / state / forwardedProps / …），
// 没有 diy 的命令通道（run.cancel / compact / skill.load …）。本兼容层映射：
//   · 最后一条 user 消息文本 → `user.message`（主命令，开一轮 run）
//   · `state`（对象）→ 先发 `state.patch`
//   · `forwardedProps.modelKey` / `reasoningEffort` → 先发 `model.set`
//   · `forwardedProps.agentId` → runtime.command 的 agentId
//   · 其余（tools / context / resume / parentRunId / 其他 forwardedProps）→ 目前不支持（见报告里的缺口清单）

import type { AgentCommand } from '@diy-agent/agent-protocol';

import type { AguiMessage } from './agui-types';

export interface ParsedRunInput {
    threadId: string;
    runId: string;
    /** 最后一条 user 消息的文本（user.message 的正文） */
    text: string;
    agentId?: string;
    modelKey?: string;
    reasoningEffort?: string;
    /** RunAgentInput.state（对象才有；其它形状忽略） */
    state?: Record<string, unknown>;
}

export type ParseResult = { ok: true; input: ParsedRunInput } | { ok: false; error: string };

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 一条 AG-UI user 消息的文本：string 或内容块数组（取 type=text 的 text） */
function textOfMessage(message: AguiMessage): string | undefined {
    const content = message.content;
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
        const parts: string[] = [];
        for (const part of content) {
            if (isRecord(part) && typeof part['text'] === 'string') parts.push(part['text']);
        }
        return parts.join('');
    }
    return undefined;
}

/** 校验并解析 RunAgentInput（spec：threadId / runId / messages 三条必填；坏输入在开流之前拒绝） */
export function parseRunAgentInput(value: unknown): ParseResult {
    if (!isRecord(value)) return { ok: false, error: 'RunAgentInput 必须是 JSON 对象' };
    const threadId = value['threadId'];
    if (typeof threadId !== 'string' || threadId === '') return { ok: false, error: '缺 threadId（非空字符串）' };
    const runId = value['runId'];
    if (typeof runId !== 'string' || runId === '') return { ok: false, error: '缺 runId（非空字符串）' };
    const messages = value['messages'];
    if (!Array.isArray(messages)) return { ok: false, error: '缺 messages（数组）' };

    let lastUser: AguiMessage | undefined;
    for (const raw of messages) {
        if (!isRecord(raw)) return { ok: false, error: 'messages 里有非对象元素' };
        if (typeof raw['id'] !== 'string') return { ok: false, error: 'messages 里每条都要有 id（字符串）' };
        if (typeof raw['role'] !== 'string') return { ok: false, error: 'messages 里每条都要有 role（字符串）' };
        if (raw['role'] === 'user') lastUser = raw as unknown as AguiMessage;
    }
    if (lastUser === undefined) return { ok: false, error: 'messages 里没有 role=user 的消息' };
    const text = textOfMessage(lastUser);
    if (text === undefined) return { ok: false, error: 'user 消息没有可读文本（content 是 string 或 {text}[]）' };

    const forwarded = isRecord(value['forwardedProps']) ? value['forwardedProps'] : undefined;
    const modelKey = typeof forwarded?.['modelKey'] === 'string' ? forwarded['modelKey'] : undefined;
    const reasoningEffort =
        typeof forwarded?.['reasoningEffort'] === 'string' ? forwarded['reasoningEffort'] : undefined;
    const agentId = typeof forwarded?.['agentId'] === 'string' ? forwarded['agentId'] : undefined;
    const state = isRecord(value['state']) && Object.keys(value['state']).length > 0 ? value['state'] : undefined;

    return {
        ok: true,
        input: {
            threadId,
            runId,
            text,
            ...(agentId === undefined ? {} : { agentId }),
            ...(modelKey === undefined ? {} : { modelKey }),
            ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
            ...(state === undefined ? {} : { state }),
        },
    };
}

/** 解析结果 → 依次要执行的 diy 命令（先前置命令，最后才是开 run 的 user.message） */
export function commandsOf(input: ParsedRunInput): AgentCommand[] {
    const commands: AgentCommand[] = [];
    if (input.state !== undefined) commands.push({ type: 'state.patch', patch: input.state });
    if (input.modelKey !== undefined || input.reasoningEffort !== undefined) {
        commands.push({
            type: 'model.set',
            ...(input.modelKey === undefined ? {} : { modelKey: input.modelKey }),
            ...(input.reasoningEffort === undefined ? {} : { reasoningEffort: input.reasoningEffort }),
        });
    }
    commands.push({ type: 'user.message', text: input.text });
    return commands;
}
