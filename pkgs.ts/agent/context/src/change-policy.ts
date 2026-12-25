// src/change-policy.ts
// 🎯 上下文单元的「变化怎么表达」策略（**依赖倒置**：机制层不懂数据结构，宿主注册翻译器）。
//
// 2026-12-25 批 17 / u34（上下文显性更新事件）：
//   · 事件化单元（第一批 journal）的变化不再「重投整个新值」，而是翻译成一条 `updates` 事件
//     （通用数据更新用语：added / updated / deleted），写进 user 信封的 `updates` 段；
//   · 机制层只认这个接口（按根键查策略 + 调 toEvents），**不看值长什么样**；
//   · 翻译失败 / 无法无损表达 / 返回空 → 调用方**回退原 vars 增量**（绝不两路同时投）。
//
// 约定：本文件只放纯类型 + 纯函数（禁止 import node:*；renderer 也会打进包）。

import { parsePath } from './path.js';
import type { ContextPath } from './types.js';

/** 数据更新事件的动作（普通数据用语，不做业务事件） */
export type UpdateOp = 'added' | 'updated' | 'deleted';

/**
 * 一条 `updates` 段的元素（**扁平单对象**——help 由 zod 派生，union 会被压扁）。
 *
 * `path` = 变化的上下文单元路径（与 vars 增量同一个 path 口径，如 `journal`）；
 * `key` = 单元内部的稳定项键（可选；像是在数组里给「第几条」—— 由策略决定）。
 */
export interface UpdateItem {
    op: UpdateOp;
    path: ContextPath;
    key?: string;
    /** 新增/变更的少量值（只放表达变化需要的部分，不追求自描述） */
    value?: unknown;
    /** `updated` 时的字段级差异（有就带；没有就只能靠 value） */
    diff?: string;
    /** `deleted` 时说明「为什么从当前视图消失」（有可靠来源才写） */
    why?: string;
}

/** 策略的输入：一个变化的原子单元（prev/next 都是该单元的原值） */
export interface ChangeInput {
    /** 变化的原子单元路径（`journal` / `batches['17']` …） */
    readonly path: ContextPath;
    /** 根键（path 第一段）—— 注册/查找用的键 */
    readonly root: string;
    /** 相对上一份（模型看过的）快照的变化种类 */
    readonly kind: 'add' | 'update' | 'remove';
    readonly prev: unknown;
    readonly next: unknown;
}

/** 策略的结论：走老路（vars 增量）还是翻译成 updates */
export type ChangeDecision = { via: 'vars' } | { via: 'updates'; items: readonly UpdateItem[] };

/**
 * 一个根键的翻译器（**纯函数**：不读库、不发消息、不生成时间 / 随机 ID）。
 *
 * 参数里的 prev/next 都是该**原子单元**的原值 —— 单元是 `journal` 时就是
 * `{ entries: [...] }`；是 `agent_md_chain['/path']` 时就是那一份文件的内容。
 */
export type ChangePolicy = (change: ChangeInput) => ChangeDecision;

/** 根键 → 翻译器（在 `createContextSession` 的选项里和 `units` 并列注入） */
export type ChangePolicies = ReadonlyMap<string, ChangePolicy>;

/** path 的根键（第一段）；解析失败 → null（按「无策略」走 vars） */
export function rootKeyOf(path: ContextPath): string | null {
    const segs = parsePath(path);
    return segs !== null && segs.length > 0 ? segs[0]! : null;
}
