// capabilities.ts —— AG-UI 能力声明（`agui.capabilities` 的骨架；u18）。
//
// 为什么：`forwardedProps.command`、`CUSTOM diy.*`、`agui.snapshot` / `agui.replay` 都是 **diy 扩展**
// —— 标准 AG-UI 客户端不认识。之前这些只能从代码/文档里猜（研究里 OpenBot 的做法是给一个
// `GET <endpoint>/capabilities` 让客户端自报能力）。这里给一份**可机读**的清单：客户端先问
// `agui.capabilities`，按它决定能发哪些命令、能收哪些 `diy.*` 扩展、哪些标准槽位还不支持。
//
// 版本：`protocolVersion` = 我们的 AG-UI 目标版本（`AGUI_PROTOCOL_VERSION`）；本对象是 diy 扩展目录
// v1（字段变化向后兼容：只加不删，删/改语义要升 protocolVersion 或加新字段）。

import { AGUI_PROTOCOL_VERSION } from './agui-types';

export interface AguiCapabilityMethod {
    name: string;
    mode: 'serverStream' | 'unary';
    desc: string;
}

export interface AguiCapabilities {
    /** AG-UI 协议版本（RunAgentInput.protocolVersion 同一值） */
    protocolVersion: string;
    /** diy 扩展目录版本（本对象自身；只加不删） */
    extensionsVersion: number;
    /** 挂在 diy-rpc 通道上的方法（名字是树内 path，线上名 = 宿主前缀 + '.' + name） */
    methods: readonly AguiCapabilityMethod[];
    /** 入站（RunAgentInput）支持面 */
    runInput: {
        /** 用到的标准字段 */
        standard: readonly string[];
        /** forwardedProps 里我们读的键（**扩展**，标准客户端不会发） */
        forwardedProps: readonly string[];
        /** 标准字段但还没接（发过来会被忽略） */
        unsupported: readonly string[];
    };
    /** 出站（AgentEvent → AG-UI）映射面 */
    events: {
        /** 走 AG-UI 标准事件名的 */
        standard: readonly string[];
        /** 走 `CUSTOM diy.<name>` 的扩展名 */
        custom: readonly string[];
        /** 重复物，故意不发 */
        dropped: readonly string[];
    };
    /** 命令通道：`forwardedProps.command.type` 支持的值（`user.message` 不走这里） */
    commands: readonly string[];
    /** 已知未支持 / 缺口（客户端别指望） */
    unsupported: readonly string[];
    /** 语义约定（人类读；机读看上面字段） */
    notes: readonly string[];
}

/** diy 扩展目录版本（只加不删；破坏性变更要升它并写进 notes） */
export const AGUI_EXTENSIONS_VERSION = 1;

export const AGUI_CAPABILITIES: AguiCapabilities = {
    protocolVersion: AGUI_PROTOCOL_VERSION,
    extensionsVersion: AGUI_EXTENSIONS_VERSION,
    methods: [
        { name: 'run', mode: 'serverStream', desc: '一条 RunAgentInput → AG-UI 事件流（每 data 帧一条事件对象）' },
        { name: 'snapshot', mode: 'unary', desc: 'diy 扩展：线程快照 AgentSnapshot + aguiSeq（AG-UI 1.0 不定义历史/持久化）' },
        { name: 'replay', mode: 'serverStream', desc: 'diy 扩展：重放 seq > fromSeq 的事件（断线补洞；不是 run 流）' },
        { name: 'capabilities', mode: 'unary', desc: 'diy 扩展：本清单' },
    ],
    runInput: {
        standard: ['threadId', 'runId', 'messages', 'state'],
        forwardedProps: ['modelKey', 'reasoningEffort', 'agentId', 'command'],
        unsupported: ['tools', 'context', 'resume', 'parentRunId'],
    },
    events: {
        standard: [
            'RUN_STARTED',
            'RUN_FINISHED',
            'RUN_ERROR',
            'TEXT_MESSAGE_START',
            'TEXT_MESSAGE_CONTENT',
            'TEXT_MESSAGE_END',
            'REASONING_START',
            'REASONING_MESSAGE_START',
            'REASONING_MESSAGE_CONTENT',
            'REASONING_MESSAGE_END',
            'REASONING_END',
            'TOOL_CALL_START',
            'TOOL_CALL_ARGS',
            'TOOL_CALL_END',
            'TOOL_CALL_RESULT',
            'STATE_SNAPSHOT',
            'ACTIVITY_SNAPSHOT',
        ],
        custom: [
            'diy.item',
            'diy.ask',
            'diy.notice',
            'diy.progress',
            'diy.turn.usage',
            'diy.context.usage',
            'diy.model.changed',
            'diy.skill.loaded',
            'diy.context.changed',
            'diy.event',
        ],
        dropped: ['item:tool', 'item:reasoning'],
    },
    commands: ['run.cancel', 'ask.answer', 'compact', 'model.set', 'skill.load', 'state.patch'],
    unsupported: [
        'resume',
        'interrupt',
        'STATE_DELTA',
        'MESSAGES_SNAPSHOT',
        'SUBAGENT_*',
        'attachments',
        'server-initiated run',
    ],
    notes: [
        '每条 agui.run 输出事件带 metadata.diy.seq（按线程单调）；断线后可用 agui.snapshot.aguiSeq 对账 + agui.replay 续',
        '入站坏输入在 RUN_STARTED 之前拒掉（error 帧 code=INVALID_ARGUMENT，无 data 帧）',
        '截断（cancel 帧/连接断）只补未闭合块的 END，不伪造 RUN_FINISHED；正常取消走 forwardedProps.command={type:"run.cancel"} → RUN_FINISHED outcome=cancelled',
        '非 user.message 的命令流也开 RUN_STARTED、收 RUN_FINISHED(metadata.diy.reason="command")',
        '事件账本是内存（有界 LRU）：重启/多实例不共享，旧事件由 agui.snapshot 兜底',
    ],
};
