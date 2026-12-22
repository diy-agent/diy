// migrate-bot.ts —— 数据迁移页的临时内存 bot（2026-12-14 用户澄清的口径）。
//
// 它**不是**一个单独实现：只是 `@diy-agent/agent` 的「安全模式（内存）Bot」
// （`createSafeBot`）在迁移阶段的一次使用 —— 身份 + 工具 + 上下文 + 模型键在这里配，
// 对话循环 / 信封 / 历史续接 / 失败回滚全在 lib 里。
//
// 安全模式的硬边界（由 lib 保证，本文件也只在宿主侧注入）：
//   · 不碰 sqlite、不碰任何 store —— 只依赖 `@diy-agent/agent` 的对话核心与
//     `@diy-agent/model-runtime` 的模型配置；身份 / 会话 / 事件一律在内存里；
//   · 迁移时主 app 还没起来（openStore 一跑，迁移就同步跑完了）—— 业务能力一个都不可用；
//   · 于是用一个内存 bot 撑着：还能**问**（对话）、还能**查**（宿主注入的状态工具）、
//     还能**决定**（宿主注入的动作工具，例如开始迁移）。
//
// 为什么不复用 entity-runtime 的 BotRuntime：那个包连带 sqlite（openStore 的第一件事就是迁库），
// 在迁移态里拉它等于「为了问一句话先把库打开」。这正是 #73 把「模型接入」拆成 model-runtime 的原因。

import type { LanguageModel, ToolSet } from 'ai';
import type { ModelPricing } from '@diy-agent/llm-provider/cost';
import type { ProviderStrategies } from '@diy-agent/llm-provider/strategies';

import {
    DEFAULT_SAFE_HUMAN,
    createSafeBot,
    safeBotAvailability,
    type Bot,
    type SafeBot,
    type SafeBotReply,
    type SafeBotTurn,
} from '@diy-agent/agent';

/** 临时 bot 的身份（固定；迁移阶段没有「房间 / 任务 / 人格配置」可读，那些都在库里） */
export const MIGRATE_BOT: Bot = {
    id: 'migrate-bot',
    name: '迁移助手',
    color: '#71717a',
    persona:
        '你在 diy2 的「数据迁移」页面里，是迁移阶段的救急助手（内存会话）。迁移期间主程序还没启动、库还没迁完，只有你能说话。\n' +
        '你能用和主 app 同款的工具：read / write / edit 读写文件、bash 跑命令（看备份与日志、sqlite3 只读查库）、' +
        'skill 取技能全文。\n' +
        '你的职责：解释这次迁移要做什么、回答迁移状态的问题；迁移失败或卡住时帮用户定位原因、给出恢复办法' +
        '（备份位置、重试 / 手工修复步骤）；在用户明确要求时用工具开始迁移。\n' +
        '迁移态下主 app 的业务 API 不可用（一律 503）—— 要看库请用 bash + sqlite3 只读，不要往库里写。\n' +
        '回答简洁；凭据（API key / 账号）一律不念出来。',
    modelKey: '',
};

/** 给模型看的工具提示（工具由宿主注入；这句只说「有哪些能力」，不替宿主列实现细节） */
export const MIGRATE_BOT_TOOLS_HINT =
    '回答简洁。读文件用 read、改文件用 write / edit、跑命令用 bash（如 sqlite3 只读查库 / 看备份）；' +
    '技能用 skill 工具按名字取全文。看迁移状态用 migrate_state（只读：版本 / 待迁移项 / 是否在跑）；' +
    '要看页面上实际显示什么（按钮 / 进度 / 填空 / 布局）用 read_page（Sightline a11y 大纲：role / 名称 / 状态 / [ref=eN]）；' +
    '要引导用户操作（滚到某处 / 高亮 + 箭头气泡指路）用 guide_page（可传 steps 标 1/2/3 多步；' +
    '反馈式：先标第 1 步，用户做完 / 回话后先 read_page 看结果再给下一步）；' +
    '要在页面上真操作（点击 / 滚动定位，如展开「已迁移」并滚到最后一项）用 act_page —— 优先 target：' +
    'agentId（若大纲里目标带稳定锚）→ role+name(+within) → text → 大纲里的 ref=eN；操作后先 read_page 看新状态；' +
    '要算 / 调 API 用 run_code（api.migrate.state() / api.page.snapshot()）；' +
    '用户明确要求开始迁移时用 migrate_start。';

/** 给界面看的一条对话（lib 的安全模式回放类型） */
export type MigrateBotTurn = SafeBotTurn;
export type MigrateBotReply = SafeBotReply;
export type MigrateBot = SafeBot;

export interface MigrateBotOptions {
    /** 算价器（实例注入；组合根 `builtinModelPricing()` / 自建一份） */
    pricing: ModelPricing;
    /** provider 策略表（实例注入；组合根 `builtinProviderStrategies()` / 自建一份） */
    providerStrategies: ProviderStrategies;
    /** 模型键；缺省 '' = 数据根的 defaultModel（model.yaml） */
    modelKey?: string;
    /** 测试注入模型实例（缺省走 model-runtime 的 modelOf） */
    model?: LanguageModel;
    /** 宿主注入的工具：迁移状态（查）/ 开始迁移（决定） */
    tools?: ToolSet;
    /** 每轮现算的规则上下文（当前迁移态摘要）；不传 = 无 */
    context?: () => string;
    /** 测试用：把停摆判定压短 */
    stallTimeouts?: { firstMs: number; idleMs: number; toolMs: number };
    /** 单轮步数上限；缺省跟随 runAgent（200）—— 迁移问答不需要那么多 */
    maxSteps?: number;
}

/**
 * 能不能用：模型配置在不在（**不**碰库）。
 *
 * 判据与 `modelOf('')` 同一把尺：有 model.yaml（DIY_HOME / DIY_MODEL_CONFIG）+ 配了 defaultModel。
 */
export function migrateBotAvailability(env: NodeJS.ProcessEnv = process.env): { available: boolean; reason?: string } {
    return safeBotAvailability(env);
}

/** 建一个迁移页用的安全模式（内存）bot：固定身份 + 迁移工具提示 + 宿主注入的其余项 */
export function createMigrateBot(options: MigrateBotOptions): MigrateBot {
    const bot: Bot = { ...MIGRATE_BOT, ...(options.modelKey === undefined ? {} : { modelKey: options.modelKey }) };
    return createSafeBot({
        human: DEFAULT_SAFE_HUMAN,
        bot,
        pricing: options.pricing,
        providerStrategies: options.providerStrategies,
        toolsHint: MIGRATE_BOT_TOOLS_HINT,
        ...(options.tools === undefined ? {} : { tools: options.tools }),
        ...(options.context === undefined ? {} : { context: options.context }),
        ...(options.model === undefined ? {} : { model: options.model }),
        ...(options.stallTimeouts === undefined ? {} : { stallTimeouts: options.stallTimeouts }),
        ...(options.maxSteps === undefined ? {} : { maxSteps: options.maxSteps }),
    });
}
