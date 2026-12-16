// migrate-bot.ts —— 数据迁移阶段的**临时内存 bot**（2026-12-14 用户澄清的口径）。
//
// 它不是恢复产品入口，而是「Bot 组件在迁移阶段的一次使用」：
//   · 迁移时主 app 还没起来（openStore 一跑，迁移就同步跑完了）—— 业务能力一个都不可用；
//   · 于是用一个内存 bot 撑着：迁移中还能**问**（对话）、还能**查**（宿主注入的状态工具）、
//     还能**决定**（宿主注入的动作工具，例如开始迁移）。
//
// **硬边界**：本模块不碰 sqlite、不碰任何 store —— 只依赖
//   `@diy-agent/agent`（对话循环 / 信封 / 事件）与 `@diy-agent/model-runtime`（模型配置）；
//   身份 / 会话（`ModelMessage[]`）/ 事件一律在内存里，工具由宿主（migrate-mode）注入。
//   所以它可以在「连库都没打开」的进程里真的跑起来（`tests/migrate-bot.test.ts` 钉住这条）。
//
// 为什么不复用 entity-runtime 的 BotRuntime：那个包连带 sqlite（openStore 的第一件事就是迁库），
// 在迁移态里拉它等于「为了问一句话先把库打开」。这正是 #73 把「模型接入」拆成 model-runtime 的原因。

import type { LanguageModel, ModelMessage, ToolSet } from 'ai';

import { promptOf, runAgent, type AgentEvent, type Author, type Bot } from '@diy-agent/agent';
import { defaultModelKeyOf, modelHome } from '@diy-agent/model-runtime';

/** 临时 bot 的身份（固定；迁移阶段没有「房间 / 任务 / 人格配置」可读，那些都在库里） */
export const MIGRATE_BOT: Bot = {
    id: 'migrate-bot',
    name: '迁移助手',
    color: '#71717a',
    persona:
        '你在 diy2 的「数据迁移」页面里，是个临时内存 bot —— 迁移期间主程序还没启动，只有你能说话。\n' +
        '你的职责：解释这次迁移要做什么、回答关于迁移状态的提问、在用户要求时用工具开始迁移。\n' +
        '你只能看到宿主注入的迁移状态（版本 / 待迁移项 / 进度）—— 看不到库里的业务数据。\n' +
        '回答简洁；凭据（API key / 账号）一律不念出来。',
    modelKey: '',
};

/** 人（迁移页上的用户）在信封里的发言人 */
const HUMAN: Author = { id: 'human:me', name: '我', color: '#999', role: 'human' };

/** 给模型看的工具提示（工具由宿主注入；这句只说「有哪些能力」，不替宿主列实现细节） */
export const MIGRATE_BOT_TOOLS_HINT =
    '回答简洁。需要看迁移状态时调用 migrate_state（只读：版本 / 待迁移项 / 是否在跑）；' +
    '用户明确要求开始迁移时调用 migrate_start。';

/** 给界面看的一条对话（UI 的 transcript；与模型看的 ModelMessage 分开记，方便刷新后回放） */
export interface MigrateBotTurn {
    role: 'human' | 'bot';
    text: string;
}

export interface MigrateBotOptions {
    /** 模型键；缺省 '' = 数据根的 defaultModel（model.yaml） */
    modelKey?: string;
    /** 测试注入模型实例（缺省走 model-runtime 的 modelOf） */
    model?: LanguageModel;
    /** 注入的环境（缺省 process.env）—— 只在真走 modelOf 时用到 */
    env?: NodeJS.ProcessEnv;
    /** 宿主注入的工具：迁移状态（查）/ 开始迁移（决定） */
    tools?: ToolSet;
    /** 每轮现算的规则上下文（当前迁移态摘要）；不传 = 无 */
    context?: () => string;
    /** 测试用：把停摆判定压短 */
    stallTimeouts?: { firstMs: number; idleMs: number; toolMs: number };
    /** 单轮步数上限；缺省跟随 runAgent（200）—— 迁移问答不需要那么多 */
    maxSteps?: number;
}

export interface MigrateBotReply {
    /** 这一轮 bot 说的话（text.delta 拼起来） */
    text: string;
    /** 这一轮失败的原因（有它就说明没收尾成功） */
    failed?: string;
}

export interface MigrateBot {
    readonly bot: Bot;
    /** 界面回放用的对话（内存；刷新页面还在，进程退出就没了） */
    readonly turns: readonly MigrateBotTurn[];
    /** 模型看的原生对话（内存） */
    readonly history: readonly ModelMessage[];
    /** 人说一句话 → 跑一轮。失败不 poison 历史（回滚到这一轮之前） */
    say(text: string, signal?: AbortSignal): Promise<MigrateBotReply>;
    /** 清空对话（换个人 / 重来） */
    reset(): void;
}

/**
 * 能不能用：模型配置在不在（**不**碰库）。
 *
 * 判据与 `modelOf('')` 同一把尺：有 model.yaml（DIY_HOME / DIY_MODEL_CONFIG）+ 配了 defaultModel。
 */
export function migrateBotAvailability(env: NodeJS.ProcessEnv = process.env): { available: boolean; reason?: string } {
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
 * 建一个临时内存 bot。
 *
 * 无 IO、无 store：所有状态都在闭包里。每次 `say` 把人的话包成信封
 * （`@diy-agent/agent` 的 `promptOf` —— 与正式房间同一种 user 消息形状），
 * 历史由 `runAgent` 的 `onStepTranscript` 回传的 assistant / tool 消息续上。
 */
export function createMigrateBot(options: MigrateBotOptions = {}): MigrateBot {
    const bot: Bot = { ...MIGRATE_BOT, ...(options.modelKey === undefined ? {} : { modelKey: options.modelKey }) };
    const history: ModelMessage[] = [];
    const turns: MigrateBotTurn[] = [];

    const say = async (text: string, signal: AbortSignal = new AbortController().signal): Promise<MigrateBotReply> => {
        const trimmed = text.trim();
        if (trimmed === '') return { text: '' };

        const before = history.length;
        history.push({ role: 'user', content: promptOf({ text: trimmed, author: HUMAN }) });
        turns.push({ role: 'human', text: trimmed });

        let reply = '';
        let failed: string | undefined;
        try {
            const events: AsyncIterable<AgentEvent> = runAgent({
                bot,
                modelKey: bot.modelKey,
                messages: [...history],
                signal,
                // 每轮现算：迁移状态在变（开始前 / 跑的时候 / 迁完），提示不能是建 bot 时那一份
                // （自由文本 → system YAML 的 `context:` 顶层块标量；不是信封）
                ...(options.context === undefined ? {} : { systemNote: options.context() }),
                ...(options.tools === undefined ? {} : { tools: options.tools }),
                toolsHint: MIGRATE_BOT_TOOLS_HINT,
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
