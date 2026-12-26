// delivery.ts —— 子 agent 的消息投递：消息构造（id / 时间 / 线程关联）+ 经 adapter 投递 + 消息流水。
//
// 边界：这里只管「一条消息怎么造、怎么送出去、送过哪些」——
//   不认识树身份与生命周期（那是 service.ts 的事），也不解释 `meta`。
import {
    SubagentError,
    type SubagentAdapter,
    type SubagentId,
    type SubagentMessage,
    type SubagentMessageQuery,
} from '@diy-agent/subagent-contracts';

/** 造一条消息所需的内容（id / 时间由 delivery 补） */
export interface SubagentComposeInput {
    fromId: SubagentId;
    toId: SubagentId;
    text: string;
    /** 回复的哪条消息 id（线程关联；不传 = 新话题） */
    replyTo?: string;
    meta?: Readonly<Record<string, unknown>>;
}

export interface SubagentDeliveryDeps {
    /** 只要 adapter 的投递那一个动作（其余能力与投递无关） */
    adapter: Pick<SubagentAdapter, 'deliver'>;
    now?: () => number;
    /** 消息 id 生成器（默认 msg-1 / msg-2 …） */
    newMessageId?: () => string;
    /** 消息流水最多记多少条（默认 1000；<= 0 = 不记） */
    historyLimit?: number;
}

export interface SubagentDelivery {
    /** 造一条消息（不投递、不进流水） */
    compose(input: SubagentComposeInput): SubagentMessage;
    /** 投递一条消息；first=true 表示「开子时的首条任务说明」。失败抛 SubagentError('adapter-failed')，message 只带底层原因（前缀由调用方加） */
    deliver(message: SubagentMessage, options?: { first?: boolean }): Promise<void>;
    /** compose + deliver；投递成功才进流水 */
    send(input: SubagentComposeInput, options?: { first?: boolean }): Promise<SubagentMessage>;
    /** 消息流水（按时间正序；query 过滤） */
    messages(query?: SubagentMessageQuery): SubagentMessage[];
}

const detailOf = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));

export function createSubagentDelivery(deps: SubagentDeliveryDeps): SubagentDelivery {
    const now = deps.now ?? ((): number => Date.now());
    let seq = 0;
    const newMessageId =
        deps.newMessageId ??
        ((): string => {
            seq += 1;
            return `msg-${String(seq)}`;
        });
    const historyLimit = deps.historyLimit ?? 1000;
    const log: SubagentMessage[] = [];

    const record = (message: SubagentMessage): void => {
        if (historyLimit <= 0) return;
        log.push(message);
        if (log.length > historyLimit) log.splice(0, log.length - historyLimit);
    };

    const compose = (input: SubagentComposeInput): SubagentMessage => ({
        id: newMessageId(),
        fromId: input.fromId,
        toId: input.toId,
        text: input.text,
        ...(input.replyTo === undefined ? {} : { replyTo: input.replyTo }),
        at: now(),
        ...(input.meta === undefined ? {} : { meta: input.meta }),
    });

    const deliver = async (message: SubagentMessage, options?: { first?: boolean }): Promise<void> => {
        try {
            await deps.adapter.deliver({ message, first: options?.first === true });
        } catch (cause) {
            throw new SubagentError('adapter-failed', detailOf(cause));
        }
        record(message);
    };

    return {
        compose,
        deliver,
        send: async (input, options) => {
            const message = compose(input);
            await deliver(message, options);
            return message;
        },
        messages: (query?: SubagentMessageQuery): SubagentMessage[] =>
            log.filter((message) => {
                if (query?.fromId !== undefined && message.fromId !== query.fromId) return false;
                if (query?.toId !== undefined && message.toId !== query.toId) return false;
                if (query?.replyTo !== undefined && message.replyTo !== query.replyTo) return false;
                return true;
            }),
    };
}
