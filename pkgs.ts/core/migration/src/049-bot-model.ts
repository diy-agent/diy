import type { Migration } from './types.js';

/**
 * bot **实例级**的模型覆盖（2026-12-04）。
 *
 * 背景：工作流一个 run 有多个步骤 bot（dev / review），它们都从任务 bot 的 profile 继承模型。
 * 用户要在工作流对话里给**单个步骤 bot** 选模型（「botprofile 先不管」）—— 那就得在实例上存一份，
 * 而不是去改共享的 profile。
 *
 * 语义：`NULL` / 空串 = 继承出生模板（现状不变）；有值 = 这个实例用这个模型。
 * 改动后需要重建该房间的 actor，session 才会用新模型（`effectiveModelKey` 读 bot.modelKey）。
 */
export const migration: Migration = {
    id: 'bot-model',
    title: 'bots.model_key（实例级模型覆盖）',
    plan: {
        from: '所有 bot 的模型都来自 profile，无法只改某一个步骤 bot',
        to: '实例可覆盖自己的模型；为空仍继承 profile',
        note: '幂等：列存在就跳过',
    },
    done: (rt) => {
        const columns = rt.db.prepare("PRAGMA table_info('bots')").all() as { name: string }[];
        return columns.some((column) => column.name === 'model_key');
    },
    up: (rt) => {
        rt.db.exec('ALTER TABLE bots ADD COLUMN model_key TEXT');
    },
};
