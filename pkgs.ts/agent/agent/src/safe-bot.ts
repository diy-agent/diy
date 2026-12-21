// safe-bot.ts —— 安全模式（内存）Bot：最小 agent 组的公开装配面。
//
// ## 什么是「安全模式」
//
// 一个能对话、能调宿主注入工具的 bot，但**没有存储、没有数据库、没有域**：
//
//   · 不碰 sqlite / 文件 / 任务域 —— 「唯一允许的外部输入」是 model-runtime 的模型配置
//     （model.yaml 里的 provider / 账号 / defaultModel）；
//   · 身份（Bot：id / name / color / persona / modelKey）、工具（ToolSet）、每轮现算的
//     情境说明（`context()`）**全部由宿主注入** —— 本模块不认识任何域概念；
//   · 会话历史（`ModelMessage[]`）与界面回放（`turns`）都在内存闭包里；进程退就没了；
//   · 一轮失败回滚到这一句之前（不 poison 下一句）。
//
// 为什么单成一个装配面而不是让每个宿主自己拼 `runAgent`：调用方要自己管的只有
// 「身份 + 工具 + 上下文 + 模型」四样，其余（信封形状、历史续接、回滚、空话不跑模型）
// 是同一套判据 —— 数据迁移页、单页 demo、别的 app 里嵌一个小对话都该是这一份实现。
//
// 使用场景（2026-12-14 用户定的口径）：迁移态主程序还没起来时，用内存 bot 撑着对话；
// 它只是「Bot 组件的一次使用」，不是产品入口。

import type { LanguageModel, ModelMessage, ToolSet } from 'ai';

import { toYaml } from '@diy-agent/context';
import { defaultModelKeyOf, modelHome } from '@diy-agent/model-runtime';

import type { ModelPricing } from '@diy-agent/llm-provider/cost';
import type { ProviderStrategies } from '@diy-agent/llm-provider/strategies';

import { DEFAULT_MAX_STEPS, runAgent, type ToolsHint } from './agent';
import { promptOf } from './user-envelope';
import type { AgentEvent, Author, Bot } from './types';

/** 界面回放用的一条对话（与模型看的 ModelMessage 分开记，方便刷新后回放） */
export interface SafeBotTurn {
    role: 'human' | 'bot';
    text: string;
}

export interface SafeBotReply {
    /** 这一轮 bot 说的话（text.delta 拼起来） */
    text: string;
    /** 这一轮失败的原因（有它就说明没收尾成功） */
    failed?: string;
}

/** 宿主没指定发言人时，人（与 bot 对话的那一方）在信封里的默认身份 */
export const DEFAULT_SAFE_HUMAN: Author = { id: 'human:me', name: '我', color: '#999', role: 'human' };

export interface SafeBotOptions {
    /** bot 的身份（必填；宿主注入：id / name / color / persona / modelKey） */
    bot: Bot;
    /** 算价器（实例注入；组合根 `builtinModelPricing()` / 自建一份） */
    pricing: ModelPricing;
    /** provider 策略表（实例注入；组合根 `builtinProviderStrategies()` / 自建一份） */
    providerStrategies: ProviderStrategies;
    /** 每轮现算的情境说明（自由文本 → system YAML 的 `context:` 顶层块标量）；不传 = 无 */
    context?: () => string;
    /** 宿主注入的工具；不传 = 无 */
    tools?: ToolSet;
    /** 给模型看的工具用法说明（结构化 map 或单字符串） */
    toolsHint?: ToolsHint;
    /** 人在信封里的发言人；缺省 `DEFAULT_SAFE_HUMAN`（human:me / 我） */
    human: Author;
    /** 测试注入模型实例（缺省按 `bot.modelKey` 走 model-runtime 的模型配置） */
    model?: LanguageModel;
    /** 单轮步数上限；缺省跟随 runAgent（200） */
    maxSteps?: number;
    /** 测试用：把停摆判定压短 */
    stallTimeouts?: { firstMs: number; idleMs: number; toolMs: number };
    /** 初始原生对话（可选；不传 = 空） */
    history?: readonly ModelMessage[];
    /** 初始界面回放（可选；不传 = 空） */
    turns?: readonly SafeBotTurn[];
}

export interface SafeBot {
    readonly bot: Bot;
    /** 界面回放用的对话（内存；进程退出就没了） */
    readonly turns: readonly SafeBotTurn[];
    /** 模型看的原生对话（内存） */
    readonly history: readonly ModelMessage[];
    /** 人说一句话 → 跑一轮。失败不 poison 历史（回滚到这一轮之前） */
    say(text: string, signal: AbortSignal): Promise<SafeBotReply>;
    /** 清空对话（换个人 / 重来） */
    reset(): void;
}

/**
 * 身份节 `vars.identity`（与正式房间同一形状）：「你是「X」，这个实体的专属 bot。」+ persona。
 * 没有名字 / 没有 persona = 整节缺席，不编。
 */
export function identityContextOf(bot: Bot): string | undefined {
    const name = bot.name.trim();
    const persona = bot.persona.trim();
    if (name === '' && persona === '') return undefined;
    const head = name === '' ? '' : `你是「${name}」，这个实体的专属 bot。`;
    const identity = [head, persona].filter((part) => part !== '').join('\n');
    return toYaml({ vars: { identity } }, 0);
}

/**
 * 「能不能用」的判据（只看模型配置，**不**碰库）：
 * 有数据根（DIY_HOME / DIY_MODEL_CONFIG）且配了 defaultModel。
 */
export function safeBotAvailability(env: NodeJS.ProcessEnv = process.env): { available: boolean; reason?: string } {
    const home = modelHome(env);
    if (home === undefined) {
        return { available: false, reason: '没有模型配置：需要数据根（含 model.yaml）里配好 provider 与账号' };
    }
    if (defaultModelKeyOf(env) === undefined) {
        return { available: false, reason: `${home}/model.yaml 里没有 defaultModel（也没配账号）` };
    }
    return { available: true };
}

/**
 * 建一个安全模式（内存）bot。
 *
 * 无 IO、无 store：所有状态都在闭包里。每次 `say` 把人的话包成信封
 * （`promptOf` —— 与正式房间同一种 user 消息形状），历史由 `runAgent` 的 `onStepTranscript`
 * 回传的 assistant / tool 消息续上。
 */
export function createSafeBot(options: SafeBotOptions): SafeBot {
    const bot = options.bot;
    const human = options.human;
    const history: ModelMessage[] = [...(options.history ?? [])];
    const turns: SafeBotTurn[] = [...(options.turns ?? [])];

    const say = async (text: string, signal: AbortSignal): Promise<SafeBotReply> => {
        const trimmed = text.trim();
        if (trimmed === '') return { text: '' };

        const before = history.length;
        history.push({ role: 'user', content: promptOf({ text: trimmed, author: human }) });
        turns.push({ role: 'human', text: trimmed });

        const systemContext = identityContextOf(bot);
        let reply = '';
        let failed: string | undefined;
        try {
            const events: AsyncIterable<AgentEvent> = runAgent({
                bot,
                modelKey: bot.modelKey,
                maxSteps: DEFAULT_MAX_STEPS,
                pricing: options.pricing,
                providerStrategies: options.providerStrategies,
                messages: [...history],
                signal,
                ...(systemContext === undefined ? {} : { systemContext }),
                // 每轮现算：上下文在变（开始前 / 跑的时候 / 迁完），提示不能是建 bot 时那一份
                ...(options.context === undefined ? {} : { systemNote: options.context() }),
                ...(options.tools === undefined ? {} : { tools: options.tools }),
                ...(options.toolsHint === undefined ? {} : { toolsHint: options.toolsHint }),
                ...(options.model === undefined ? {} : { model: options.model }),
                ...(options.stallTimeouts === undefined ? {} : { stallTimeouts: options.stallTimeouts }),
                ...(options.maxSteps === undefined ? {} : { maxSteps: options.maxSteps }),
                onStepTranscript: (messages) => {
                    history.push(...messages);
                },
            });
            for await (const event of events) {
                if (event.type === 'text.delta') reply += event.delta;
                else if (event.type === 'run.failed') failed = event.message;
            }
        } catch (error) {
            // runAgent 正常把失败变成 run.failed；走到这里的是装配置失败（modelOf 抛：缺 key / 缺 defaultModel）
            failed = error instanceof Error ? error.message : String(error);
        }

        if (failed !== undefined) {
            history.length = before;
            turns.pop();
            return { text: reply, failed };
        }
        if (reply.trim() !== '') turns.push({ role: 'bot', text: reply });
        return { text: reply };
    };

    return {
        bot,
        turns,
        history,
        say,
        reset: (): void => {
            history.length = 0;
            turns.length = 0;
        },
    };
}
