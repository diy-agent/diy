// src/shared/context/step-delta.ts
// 🎯 一步的**变量增量**（user 消息里的 `vars:` 一段）—— 真发与单测的唯一口径。
//
// ── 契约（##442 用户 2026-10-27；##520 合为一段）──
//   · 变量没变 ⇒ 空串（调用方据此**不注入**：不发消息、不加字节 ⇒ 前缀缓存不动）
//   · 变了 ⇒ 只列**变化的原子单元**，值是变更后的新值；"变几个字段就发几个字段"
//   · 单元整体消失 ⇒ 该 path 落 `null`（不是静默不发 —— 否则模型一直按旧值干活）
//   · 段内顺序 = path 字典序（同一份变化两次渲染逐字节相同）
//
// ── 为什么只有这一条路（不要把增量塞回 system）──
//   段首 system 是快照（`snapshot.ts` / `session.ts`），段内不重建（换段才重建：压缩 / help 变 /
//   不可控前缀变）。任何"这里改一下 system
//   更直接"的写法都会让整段历史每轮按 cache miss 计费 —— 实测 ##266 单步成本 ×12。
//
// 约定：本文件只放纯函数，禁止 import node:*（renderer 会打进包）。

import { controlDeltaDelivery, type DeliveryPart } from './delivery.js';
import { rootKeyOf, type ChangePolicies, type UpdateItem } from './change-policy.js';
import { getValue } from './tree.js';
import type { ContextPath } from './types.js';
import { atomicUnitPaths, changesOf, type CtxChangeItem, type CtxSnapshot } from './changelog.js';

/** 本步增量的全部产出（文本给 wire；paths 给观测/断言；part 给需要行号的调用点） */
export interface StepDelta {
    /** 要追加进 user 消息的文本；空串 = 这一步什么都没变（**不要注入**） */
    text: string;
    /** 变化的原子单元（字典序；**全部**变化，含已路由到 updates 的） */
    paths: ContextPath[];
    /** 排他路由后走 vars 增量的单元（无策略时 = paths） */
    varsPaths: ContextPath[];
    /** 排他路由后走 `updates` 段的数据更新事件 */
    updates: UpdateItem[];
    /** 完整投递段（bytes / 行号映射） */
    part: DeliveryPart;
}

/**
 * 一个变化单元 → 策略路由（**排他**：要么 updates，要么 vars；要么回退 vars）。
 *
 * 回退（返回 null）的四种情形（u34 定案 2026-12-25）：无策略 / 策略抛错 / 策略给空 /
 * 策略自己选 `via:'vars'` —— 一律走原 vars 增量，**绝不两路同时投**。
 */
function routeChange(
    change: CtxChangeItem,
    prev: DeltaSnapshot,
    next: DeltaSnapshot,
    policies: ChangePolicies | undefined,
): UpdateItem[] | null {
    if (policies === undefined || policies.size === 0) return null;
    const root = rootKeyOf(change.path);
    if (root === null) return null;
    const policy = policies.get(root);
    if (policy === undefined) return null;
    try {
        const decision = policy({
            path: change.path,
            root,
            kind: change.type,
            prev: getValue(prev.tree, change.path),
            next: getValue(next.tree, change.path),
        });
        if (decision.via !== 'updates') return null;
        if (decision.items.length === 0) return null;
        return [...decision.items];
    } catch {
        return null;
    }
}

/** 只需要两份快照的值树 + hash 表（`Delivery` 与 `CtxSnapshot` 都满足） */
export type DeltaSnapshot = Pick<CtxSnapshot, 'tree' | 'valueHashes'>;

/**
 * 两份快照 → 本步增量。
 *
 * `prev` **必须是"上一次给模型看过的树"**，不是本轮轮首值：跨轮变化（用户改完正文再来问）
 * 恰恰发生在轮首之前，用轮首值当基准就永远看不见（##310 五轮的老 bug）。
 */
export function stepDeltaOf(
    prev: DeltaSnapshot,
    next: DeltaSnapshot,
    units: readonly ContextPath[] = atomicUnitPaths(),
    /** 变更策略（u34）：按根键查；缺省/无策略时行为与旧版逐字节一致 */
    policies?: ChangePolicies,
): StepDelta {
    // 单元集 = 本轮 units ∪ 上一份快照实际投过的（`prev.tree.places`）。
    // 为什么要并：map 型单元（`skills['名']` / `kb['路径']` / `agent_md_chain['路径']`）的
    // key 消失后已经不在本轮的 `units` 里 —— 只按本轮名单比，那条**永远比不出来**，
    // 模型手里就一直留着旧值（`path: null` 的契约落空；2026-12-16 实测 skills/docs 删除）。
    const all = [...new Set([...units, ...prev.tree.places])];
    const changed = changesOf(prev, next, all);
    const paths = changed.map((c) => c.path);
    const varsPaths: ContextPath[] = [];
    const updates: UpdateItem[] = [];
    for (const change of changed) {
        const routed = routeChange(change, prev, next, policies);
        if (routed === null) varsPaths.push(change.path);
        else updates.push(...routed);
    }
    const part = controlDeltaDelivery(next.tree, varsPaths, updates);
    return { text: part.text, paths, varsPaths, updates, part };
}
