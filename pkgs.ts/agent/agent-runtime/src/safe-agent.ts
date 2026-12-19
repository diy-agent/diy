// safe-agent.ts —— createSafeAgent：把「安全模式（内存）Bot」包成 AgentAdapter。
//
// 安全模式 = 不碰存储、无域：唯一外部输入是模型配置（或宿主注入的 `model`）；
// 历史来自 runtime 传入的 `input.history`（安全模式下 store 缺省是内存，进程退即失）；
// 身份 / 工具 / 每轮情境说明都由宿主注入。内核就是 `@diy-agent/agent` 的 `runAgent`。
//
// 事件映射（内核 → wire）：text.delta / reasoning.delta / tool.started → tool.call /
// tool.completed → tool.result；`run.failed` 变成 Observable 的 error（runtime 再转成 run.failed 事件）。

import type { LanguageModel, ModelMessage, ToolSet } from 'ai';
import { tool } from 'ai';
import { z } from 'zod';

import {
    identityContextOf,
    promptOf,
    runAgent,
    type AgentEvent as CoreAgentEvent,
    type Author,
    type Bot,
    type ToolsHint,
} from '@diy-agent/agent';
import { contextWindowOf } from '@diy-agent/model-runtime';

import type { AgentAuthor, AgentEvent, AgentItem, AgentStepInfo } from '@diy-agent/agent-protocol';

import type { AgentContextSession } from './context';
import type { AgentAdapter, AgentRunInput, AgentSkillProvider, Observable } from './types';

export interface SafeAgentOptions {
    /** bot 的身份（必填）：id / name / color / persona / modelKey */
    bot: Bot;
    /** adapter id；缺省 = bot.id */
    id?: string;
    /** 覆盖 bot.modelKey（缺省用 bot.modelKey；空串 = 数据根 defaultModel） */
    modelKey?: string;
    /** 测试注入模型实例（缺省按 modelKey 走 model-runtime 的模型配置） */
    model?: LanguageModel;
    /** 宿主注入的工具（不传 = 用 runtime 传进来的 `input.tools`） */
    tools?: ToolSet;
    /** 给模型看的工具用法说明 */
    toolsHint?: ToolsHint;
    /** 每轮现算的情境说明（自由文本 → system 的 `context:` 块） */
    context?: () => string;
    /** 人在信封里的发言人；缺省 human:me / 我 */
    human?: Author;
    /** 单轮步数上限；缺省跟随 runAgent（200） */
    maxSteps?: number;
    /** 测试用：把停摆判定压短 */
    stallTimeouts?: { firstMs: number; idleMs: number; toolMs: number };
    /** 可选技能源：提供 `skill` 工具，并把技能索引 / 本轮引用的正文注入上下文 */
    skills?: AgentSkillProvider;
    /** 可选结构化上下文会话（YAML 信封 + 每步 vars 增量）；按 threadId 取（工厂）= 线程级隔离 */
    contextSession?: AgentContextSession | ((threadId: string) => AgentContextSession | undefined);
}

const DEFAULT_HUMAN: Author = { id: 'human:me', name: '我', color: '#999', role: 'human' };

function authorOf(author: AgentAuthor): Author {
    // wire 的 role 有 'tool'，diy 的 Author 只有 human/bot/system —— 归到 system（只给信封用）
    const role: Author['role'] = author.role === 'tool' ? 'system' : author.role;
    return { id: author.id, name: author.name, color: author.color ?? '#999', role };
}

/** 时间线里的 chat 条目 → 模型看的 ModelMessage（只取 human/bot 的 chat 文本） */
function historyMessages(items: readonly AgentItem[]): ModelMessage[] {
    const messages: ModelMessage[] = [];
    for (const item of items) {
        if (item.type !== 'chat' || typeof item.text !== 'string' || item.text.trim() === '') continue;
        const author = item.author;
        if (author === undefined) continue;
        if (author.role === 'human') {
            messages.push({ role: 'user', content: promptOf({ text: item.text, author: authorOf(author) }) });
        } else if (author.role === 'bot') {
            messages.push({ role: 'assistant', content: item.text });
        }
    }
    return messages;
}

function mapCoreEvent(event: CoreAgentEvent, runId: string): AgentEvent | undefined {
    switch (event.type) {
        case 'text.delta':
            return { type: 'text.delta', runId, delta: event.delta };
        case 'reasoning.delta':
            return { type: 'reasoning.delta', runId, delta: event.delta };
        case 'tool.started':
            return { type: 'tool.call', runId, callId: event.toolCallId, name: event.name, input: event.args };
        case 'tool.completed':
            return {
                type: 'tool.result',
                runId,
                callId: event.toolCallId,
                output: event.result,
                ...(event.error === undefined ? {} : { isError: true }),
            };
        case 'run.failed':
            throw new Error(event.message);
        default:
            return undefined;
    }
}

export function createSafeAgent(options: SafeAgentOptions): AgentAdapter {
    const bot = options.bot;
    const human = options.human ?? DEFAULT_HUMAN;
    return {
        id: options.id ?? bot.id,
        author: { id: bot.id, name: bot.name, ...(bot.color === '' ? {} : { color: bot.color }), role: 'bot' },
        run(input: AgentRunInput): Observable<AgentEvent> {
            return {
                subscribe(observer) {
                    const controller = new AbortController();
                    const onAbort = (): void => controller.abort();
                    if (input.signal.aborted) controller.abort();
                    else input.signal.addEventListener('abort', onAbort);

                    void (async () => {
                        try {
                            const cmd = input.command;
                            if (cmd.type !== 'user.message') {
                                observer.complete?.();
                                return;
                            }
                            const messages = historyMessages(input.history);
                            messages.push({ role: 'user', content: promptOf({ text: cmd.text, author: human }) });
                            /** 线程级上下文会话：传工厂 = 每线程一份（不共享 step/commit 状态） */
                            const contextSession =
                                typeof options.contextSession === 'function'
                                    ? options.contextSession(input.threadId)
                                    : options.contextSession;
                            const systemContext =
                                options.contextSession !== undefined
                                    ? contextSession?.system()
                                    : identityContextOf(bot);
                            /** 技能索引 + 本轮 `/skill:<名>` 引用的正文 → 注入 systemNote */
                            const skillIndex =
                                options.skills === undefined
                                    ? ''
                                    : options.skills
                                          .list()
                                          .map((item) => `- ${item.name}：${item.desc}`)
                                          .join('\n');
                            const skillBodies = (input.skills ?? [])
                                .filter((item) => item.content !== undefined && item.content !== '')
                                .map((item) => `## 技能 ${item.name}\n${item.content}`)
                                .join('\n\n');
                            const systemNote = [
                                options.context?.(),
                                skillIndex === '' ? undefined : `可用技能（用 skill 工具取全文，或用 /skill:<名> 引用）：\n${skillIndex}`,
                                skillBodies === '' ? undefined : `本轮引用的技能正文：\n${skillBodies}`,
                            ]
                                .filter((part): part is string => part !== undefined && part !== '')
                                .join('\n\n');
                            /** 每步明细（runAgent 的 onStepUsage）→ 结束时发成 step 条目（执行视图） */
                            const steps: AgentStepInfo[] = [];
                            const baseTools = options.tools ?? input.tools;
                            const skillTool =
                                options.skills === undefined
                                    ? undefined
                                    : tool({
                                          description:
                                              '**何时用**：要用某个技能（名字在上下文技能索引里）时**先调它**拿 SKILL.md 正文。' +
                                              '按名字读一个技能的全文（SKILL.md）；名字不存在时返回候选清单。',
                                          inputSchema: z.object({ name: z.string().min(1).describe('技能名') }),
                                          execute: async ({ name }) => {
                                              const hit = options.skills!.load(name);
                                              if (hit === undefined) {
                                                  return {
                                                      ok: false as const,
                                                      error: `没有这个技能：${name}`,
                                                      candidates: options.skills!.list()
                                                          .map((item) => item.name)
                                                          .slice(0, 40),
                                                  };
                                              }
                                              return { ok: true as const, ...hit };
                                          },
                                      });
                            const tools =
                                baseTools === undefined && skillTool === undefined
                                    ? undefined
                                    : {
                                          ...(baseTools ?? {}),
                                          ...(skillTool === undefined ? {} : { skill: skillTool }),
                                      };
                            const modelKey = input.model?.modelKey ?? options.modelKey ?? bot.modelKey;
                            const reasoningEffort = input.model?.reasoningEffort;
                            const windowTokens = contextWindowOf(modelKey);
                            const events = runAgent({
                                bot,
                                modelKey,
                                messages,
                                signal: controller.signal,
                                ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
                                ...(systemContext === undefined ? {} : { systemContext }),
                                ...(systemNote === '' ? {} : { systemNote }),
                                ...(contextSession === undefined
                                    ? {}
                                    : {
                                          takeDelta: () => contextSession.step(),
                                          commitDelta: () => contextSession.commit(),
                                      }),
                                ...(tools === undefined ? {} : { tools }),
                                ...(options.toolsHint === undefined ? {} : { toolsHint: options.toolsHint }),
                                ...(options.model === undefined ? {} : { model: options.model }),
                                ...(options.maxSteps === undefined ? {} : { maxSteps: options.maxSteps }),
                                ...(options.stallTimeouts === undefined ? {} : { stallTimeouts: options.stallTimeouts }),
                                onContextUsage: (usage) => {
                                    observer.next?.({
                                        type: 'context.usage',
                                        runId: input.runId,
                                        tokens: usage.inputTokens,
                                        ...(windowTokens === undefined ? {} : { windowTokens }),
                                    });
                                },
                                onStepUsage: (info) => {
                                    steps.push({
                                        step: info.step,
                                        ...(info.modelKey === '' ? {} : { modelKey: info.modelKey }),
                                        ...(info.status === undefined ? {} : { status: info.status }),
                                        ...(info.finishReason === undefined ? {} : { finishReason: info.finishReason }),
                                        ...(info.durationMs === undefined ? {} : { durationMs: info.durationMs }),
                                        usage: {
                                            inputTokens: info.usage.inputTokens,
                                            outputTokens: info.usage.outputTokens,
                                            ...(info.usage.cacheReadTokens === undefined
                                                ? {}
                                                : { cacheReadTokens: info.usage.cacheReadTokens }),
                                            ...(info.usage.cacheWriteTokens === undefined
                                                ? {}
                                                : { cacheWriteTokens: info.usage.cacheWriteTokens }),
                                        },
                                    });
                                },
                            });
                            for await (const event of events) {
                                const mapped = mapCoreEvent(event, input.runId);
                                if (mapped !== undefined) observer.next?.(mapped);
                            }
                            for (const stepInfo of steps) {
                                observer.next?.({
                                    type: 'item',
                                    item: {
                                        id: `step-${input.runId}-${String(stepInfo.step)}`,
                                        at: Date.now(),
                                        type: 'step',
                                        status: 'done',
                                        data: { stepInfo },
                                    },
                                });
                            }
                            observer.complete?.();
                        } catch (error) {
                            if (controller.signal.aborted) {
                                observer.complete?.();
                                return;
                            }
                            observer.error?.(error);
                        } finally {
                            input.signal.removeEventListener('abort', onAbort);
                        }
                    })();

                    return {
                        unsubscribe(): void {
                            controller.abort();
                        },
                    };
                },
            };
        },
    };
}
