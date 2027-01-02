// command.ts —— 入站：AG-UI RunAgentInput → diy 的 AgentCommand（纯函数，无 IO）。
//
// AG-UI 一次 run 只带 RunAgentInput（threadId / runId / messages / state / forwardedProps / …），
// 没有 diy 的命令通道（run.cancel / compact / skill.load …）。本兼容层映射：
//   · 最后一条 user 消息文本 → `user.message`（主命令，开一轮 run；没有 user 消息时可省）
//   · `state`（对象）→ 先发 `state.patch`
//   · `forwardedProps.modelKey` / `reasoningEffort` → 先发 `model.set`
//   · `forwardedProps.command` → **diy 命令通道**（AgentCommand 对象；自定义传输扩展）——
//     AG-UI 1.0 没有命令帧，标准客户端不会有它；diy 自己的客户端（WS 绑定）用它带
//     run.cancel / compact / ask.answer / skill.load / model.set 这类非 run 命令
//   · `forwardedProps.agentId` → runtime.command 的 agentId
//   · 其余（tools / context / resume / parentRunId / 其他 forwardedProps）→ 目前不支持（见报告里的缺口清单）

import type { AgentCommand } from '@diy-agent/agent-protocol';

import type { AguiMessage } from './agui-types';

export interface ParsedRunInput {
    threadId: string;
    runId: string;
    /** 最后一条 user 消息的文本（没有 user 消息时缺省——只带 forwardedProps.command 的命令帧） */
    text?: string;
    agentId?: string;
    modelKey?: string;
    reasoningEffort?: string;
    /** RunAgentInput.state（对象才有；其它形状忽略） */
    state?: Record<string, unknown>;
    /** forwardedProps.command：diy 命令（自定义传输扩展；user.message 不允许走这里） */
    command?: AgentCommand;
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

/** forwardedProps.command 的浅校验（形状对得上 AgentCommand 才收；深校验交给 runtime） */
function parseForwardedCommand(
    value: unknown,
): { ok: true; command: AgentCommand } | { ok: false; error: string } | undefined {
    if (value === undefined) return undefined;
    if (!isRecord(value)) return { ok: false, error: 'forwardedProps.command 必须是对象（diy AgentCommand）' };
    const type = value['type'];
    if (typeof type !== 'string' || type === '') {
        return { ok: false, error: 'forwardedProps.command.type 必须是非空字符串' };
    }
    switch (type) {
        case 'user.message':
            // user.message 的正文来自 messages（最后一条 role=user）；两个入口并存会分不清谁先谁后
            return { ok: false, error: 'user.message 请写在 messages 里（最后一条 role=user），不用 forwardedProps.command' };
        case 'run.cancel':
            return { ok: true, command: { type: 'run.cancel' } };
        case 'ask.answer': {
            const askId = value['askId'];
            if (typeof askId !== 'string' || askId === '') {
                return { ok: false, error: 'ask.answer 缺 askId（非空字符串）' };
            }
            if (value['answer'] === undefined) return { ok: false, error: 'ask.answer 缺 answer' };
            return { ok: true, command: value as unknown as AgentCommand };
        }
        case 'skill.load': {
            const name = value['name'];
            if (typeof name !== 'string' || name === '') {
                return { ok: false, error: 'skill.load 缺 name（非空字符串）' };
            }
            return { ok: true, command: { type: 'skill.load', name } };
        }
        case 'compact': {
            const command: AgentCommand = {
                type: 'compact',
                ...(typeof value['keepTurns'] === 'number' ? { keepTurns: value['keepTurns'] } : {}),
                ...(value['strategy'] === 'recall' || value['strategy'] === 'summary' || value['strategy'] === 'reset'
                    ? { strategy: value['strategy'] }
                    : {}),
            };
            return { ok: true, command };
        }
        case 'model.set': {
            const modelKey = value['modelKey'];
            const reasoningEffort = value['reasoningEffort'];
            if (typeof modelKey !== 'string' && typeof reasoningEffort !== 'string') {
                return { ok: false, error: 'model.set 至少要有 modelKey 或 reasoningEffort（字符串）' };
            }
            return {
                ok: true,
                command: {
                    type: 'model.set',
                    ...(typeof modelKey === 'string' ? { modelKey } : {}),
                    ...(typeof reasoningEffort === 'string' ? { reasoningEffort } : {}),
                },
            };
        }
        case 'state.patch': {
            if (!isRecord(value['patch'])) return { ok: false, error: 'state.patch 缺 patch（对象）' };
            return { ok: true, command: { type: 'state.patch', patch: value['patch'] } };
        }
        default:
            return { ok: false, error: `forwardedProps.command.type 不认识：${type}` };
    }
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

    const forwarded = isRecord(value['forwardedProps']) ? value['forwardedProps'] : undefined;
    const forwardedCommand = parseForwardedCommand(forwarded?.['command']);
    if (forwardedCommand !== undefined && !forwardedCommand.ok) return { ok: false, error: forwardedCommand.error };

    let lastUser: AguiMessage | undefined;
    for (const raw of messages) {
        if (!isRecord(raw)) return { ok: false, error: 'messages 里有非对象元素' };
        if (typeof raw['id'] !== 'string') return { ok: false, error: 'messages 里每条都要有 id（字符串）' };
        if (typeof raw['role'] !== 'string') return { ok: false, error: 'messages 里每条都要有 role（字符串）' };
        if (raw['role'] === 'user') lastUser = raw as unknown as AguiMessage;
    }
    const command = forwardedCommand === undefined ? undefined : forwardedCommand.command;
    const modelKey = typeof forwarded?.['modelKey'] === 'string' ? forwarded['modelKey'] : undefined;
    const reasoningEffort =
        typeof forwarded?.['reasoningEffort'] === 'string' ? forwarded['reasoningEffort'] : undefined;
    const agentId = typeof forwarded?.['agentId'] === 'string' ? forwarded['agentId'] : undefined;
    // 空对象 `{}` 也算 state（= 一条空的 state.patch）：以前当「没 state」处理，会把 `state:{}` 单独送来的
    // 命令帧误拒成 INVALID_ARGUMENT。非对象（null / 数组 / 标量）仍忽略。
    const state = isRecord(value['state']) ? value['state'] : undefined;

    // 没有 user 消息时：必须带点「开场的东西」（命令通道 / state / modelKey），否则是空跑一条流
    const hasCommand =
        command !== undefined || state !== undefined || modelKey !== undefined || reasoningEffort !== undefined;
    if (lastUser === undefined && !hasCommand) {
        return { ok: false, error: 'messages 里没有 role=user 的消息（也没有 forwardedProps.command / state / modelKey）' };
    }
    const text = lastUser === undefined ? undefined : textOfMessage(lastUser);
    if (lastUser !== undefined && text === undefined) {
        return { ok: false, error: 'user 消息没有可读文本（content 是 string 或 {text}[]）' };
    }

    return {
        ok: true,
        input: {
            threadId,
            runId,
            ...(text === undefined ? {} : { text }),
            ...(agentId === undefined ? {} : { agentId }),
            ...(modelKey === undefined ? {} : { modelKey }),
            ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
            ...(state === undefined ? {} : { state }),
            ...(command === undefined ? {} : { command }),
        },
    };
}

/** 解析结果 → 依次要执行的 diy 命令（前置命令 → 命令通道 → 最后才是开 run 的 user.message） */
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
    if (input.command !== undefined) commands.push(input.command);
    if (input.text !== undefined) commands.push({ type: 'user.message', text: input.text });
    return commands;
}
