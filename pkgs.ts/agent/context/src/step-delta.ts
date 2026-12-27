// src/step-delta.ts
// 🎯 一步的**上下文增量**（user 信封里的 `updates` 一段）—— 真发与单测的唯一口径。
//
// ── 契约（u37，2026-12-27 用户裁）──
//   · 不再有「vars 增量」老路：**只发 updates**（单元名 → { causes?, changes }）；
//   · context 模块自己算通用 deep diff：上次真发过的值（prev 快照）vs 当前值（next 快照）；
//   · 变化非空才发；单元净零变化整组不出现（调用方据此不注入：不加字节 ⇒ 前缀缓存不动）；
//   · 信号层（ChangeSignal）只用于唤醒/UI + 给对应单元挂 causes；净零信号不污染上下文。
//
// 约定：本文件只放纯函数，禁止 import node:*（renderer 会打进包）。

import { controlDeltaDelivery, type DeliveryPart } from './delivery.js';
import { getValue, isPlainObject } from './tree.js';
import { subsetOf } from './wire-render.js';
import type { ContextPath, ContextTreeState } from './types.js';
import { deepEqual, diffDelivered, type ChangeSignal, type Updates } from './updates.js';

/** 本步增量的全部产出（文本给 wire；paths 给观测/断言；part 给需要行号的调用点） */
export interface StepDelta {
    /** 要追加进 user 消息的文本；空串 = 这一步什么都没变（**不要注入**） */
    text: string;
    /** 变化的原子单元（字典序；含顶层静态段如 help）——观测/断言用 */
    paths: ContextPath[];
    /** 按单元分组的 updates（空对象 = 无变化） */
    updates: Updates;
    /** 本步收到的信号（唤醒/UI 用；原样透传） */
    signals: ChangeSignal[];
    /** 完整投递段（bytes / 行号映射） */
    part: DeliveryPart;
}

/**
 * 上一份「模型看过的」快照：
 *   · `tree`：单元节点树（places 决定哪些单元 / 子单元真的投过；值里含 help 与 vars）；
 */
export interface DeltaSnapshot {
    tree: ContextTreeState;
}

/** 快照 → 已投递的顶层值对象（顶层 = 单元名，值是那个单元的子集） */
function deliveredValuesOf(snap: DeltaSnapshot): Record<string, unknown> {
    const vars = subsetOf(snap.tree, snap.tree.places);
    return isPlainObject(vars) ? vars : {};
}

/** 变化的原子单元路径（单元列表值深比较；含顶层静态段） */
function changedPathsOf(
    prev: DeltaSnapshot,
    next: DeltaSnapshot,
    units: readonly ContextPath[],
): ContextPath[] {
    const all = [...new Set([...units, ...prev.tree.places, ...next.tree.places])].sort();
    const out = all.filter((p) => !deepEqual(getValue(prev.tree, p), getValue(next.tree, p)));
    return [...new Set(out)].sort();
}

/**
 * 两份快照 → 本步增量（通用 deep diff）。
 *
 * `prev` **必须是"上一次给模型看过的树"**，不是本轮轮首值：跨轮变化（用户改完正文再来问）
 * 恰恰发生在轮首之前，用轮首值当基准就永远看不见（##310 五轮的老 bug）。
 */
export function stepDeltaOf(
    prev: DeltaSnapshot,
    next: DeltaSnapshot,
    units?: readonly ContextPath[],
    signals: readonly ChangeSignal[] = [],
): StepDelta {
    const allUnits = units ?? [...new Set([...prev.tree.places, ...next.tree.places])].sort();
    const paths = changedPathsOf(prev, next, allUnits);
    const updates = diffDelivered(deliveredValuesOf(prev), deliveredValuesOf(next), signals);
    const part = controlDeltaDelivery(updates);
    return { text: part.text, paths, updates, signals: [...signals], part };
}
