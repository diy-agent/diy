// workModes.ts —— 输入框的「工作方式」：引擎只提供 step_next 机制，规范来自**外部**。
//
// 2026-12-17 用户裁：真正的形态是「我们提供引擎，由外部规则（skill / 文本）驱动」——
// 于是这里**不再内置业务流程模板**，只留三种来源：
//   · 普通对话：原样发送（默认）；
//   · 技能：选一个 skill，发送时把 `/skill:<名>` 顶在最前面 —— 服务端 `expandSkillCommand`
//     会把 SKILL.md 全文展开成 `<skill …>` 块交给模型（既有通道，见 apps/diy2/server/app.ts）；
//   · 自定义规范：一段文本接在用户原文后面（本地 per-chat 持久化）。
// 引擎侧的 step_next 工具描述 / toolsHint 也只讲机制（一轮一步 + action contract + note），
// 不含「开发→复审→交付」这类具体业务步骤。

export type WorkModeState =
    | { kind: 'normal' }
    | { kind: 'skill'; skill: string }
    | { kind: 'custom'; text: string };

export const NORMAL_WORK_MODE: WorkModeState = { kind: 'normal' };

/** chip 上的名字 */
export function workModeLabel(state: WorkModeState): string {
    if (state.kind === 'skill') return `技能：${state.skill}`;
    if (state.kind === 'custom') return '自定义规范';
    return '普通对话';
}

/**
 * 拼出**真正发出去的正文**。
 *   · 普通对话：原样（不动一个字节）；
 *   · 技能：`/skill:<名> <原文>` —— 命令必须在最前（服务端按 `^/skill:` 匹配展开）；
 *   · 自定义：原文在前、规范在后（人先看懂自己说了什么）；空白规范当普通对话。
 */
export function applyWorkMode(state: WorkModeState, input: string): string {
    if (state.kind === 'skill') return `/skill:${state.skill} ${input}`;
    if (state.kind === 'custom') {
        const rule = state.text.trim();
        return rule === '' ? input : `${input}\n\n${rule}`;
    }
    return input;
}

// ── 持久化（localStorage，按房间）────────────────────────────

const STORAGE_PREFIX = 'diy2.workMode.';

function storageOf(): Storage | undefined {
    try {
        return globalThis.localStorage;
    } catch {
        return undefined;
    }
}

/** 读这个房间上次选的工作方式；没有 / 坏数据 ⇒ 普通对话（不抛错） */
export function loadWorkMode(chatId: string, storage: Storage | undefined = storageOf()): WorkModeState {
    try {
        const raw = storage?.getItem(STORAGE_PREFIX + chatId);
        if (raw === null || raw === undefined) return NORMAL_WORK_MODE;
        const parsed = JSON.parse(raw) as Partial<{ kind: string; skill: string; text: string }>;
        if (parsed.kind === 'skill' && typeof parsed.skill === 'string' && parsed.skill !== '') {
            return { kind: 'skill', skill: parsed.skill };
        }
        if (parsed.kind === 'custom' && typeof parsed.text === 'string' && parsed.text.trim() !== '') {
            return { kind: 'custom', text: parsed.text };
        }
    } catch {
        // 存储不可用 / JSON 坏了：退回默认，不拖累发送
    }
    return NORMAL_WORK_MODE;
}

/** 存这个房间的工作方式（普通对话 = 删 key，不占地方） */
export function saveWorkMode(chatId: string, state: WorkModeState, storage: Storage | undefined = storageOf()): void {
    try {
        if (state.kind === 'normal') {
            storage?.removeItem(STORAGE_PREFIX + chatId);
            return;
        }
        storage?.setItem(STORAGE_PREFIX + chatId, JSON.stringify(state));
    } catch {
        // 存不下（隐私模式 / 配额满）：本次会话仍然生效，只是刷新不回填
    }
}
