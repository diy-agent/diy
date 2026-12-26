// session.ts —— 上下文会话的**唯一门面**：组装、段首快照、增量、提交，全在这一次性收口。
//
// 为什么要有它（2026-11-19）：
//   在此之前，`assembleFromProviders → treeOfGlobals → stepDeltaOf → buildDelivery →
//   segmentSnapshot` 是一条**每个宿主自己拼**的五步仪式（diy-app / bot 各一份，diy2 将成第三份）。
//   缓存规则（system 段内逐字复用、变化只走 user 增量、空增量不产消息）散在各处 ⇒
//   「函数测试全绿、缓存还是失效」是结构必然。
//
// 门面只暴露四个动作：
//   open()   —— 组装一次、固定 system（首轮 / 换段 / 重启恢复：同段逐字复用 `initialSystem`，
//               help 段变了才重建）；返回快照
//   step()   —— 现算全量树，和上一次「模型看过的树」比出增量（不提交）
//   commit() —— 本步结束（**成败都调**，与 bot 的 finally 语义一致）
//   reset()  —— 丢快照；下一次 open 重建 system
//
// 不变量（测试守的就是这几条；⚠️ **缓存契约，严肃**：破一次 = 整段历史按 cache miss
// 计费，实测 18× 价差 —— 改本文件前先读 `context/tests/{snapshot,session}.test.ts` 与
// `entity-runtime/tests/context-prefix-stability.test.ts`）：
//   · `system` 在 open 之后逐字不变；`step` 永不改它
//   · 重启恢复同段（help 未变、有顶格 `vars:`）→ 逐字沿用上次的 system + cursor
//     （离开期间变化走 user 增量）；只有 help 段变了 / 老格式 / 无快照才重建
//   · `step().user` 为空串 ⇒ **不要发消息**（不加字节、不砸缓存）
//   · `step` 只列变化的原子单元，值是变更后的新值

import type { z } from 'zod';

import { buildDelivery, type Delivery } from './delivery.js';
import { parseEnvelopeObject } from './envelope.js';
import { assembleFromProviders, helpsOf, type ContextProvider } from './provider.js';
import { describeSchema, type SchemaDoc } from './schema/schema-doc.js';
import { presentOpen, type PresentationStrategy } from './presentation.js';
import { stepDeltaOf, type DeltaSnapshot, type StepDelta } from './step-delta.js';
import type { ContextPath } from './types.js';
import type { ChangeSignal } from './updates.js';

/**
 * 每个 provider 的**结构说明**：声明的优先，缺的按 schema 补。
 *
 * 为什么必须在门面里补（2026-12-09 实测）：`buildHelpDoc` 的写法是
 * `opts.helps ?? describeSchema(...)` —— 而宿主没挂 help 时 `helpsOf()` 返回的是
 * **空对象**，空对象不是 nullish ⇒ zod 退路永远走不到，`help.vars` 底下只剩一句 `desc`
 * （diy2 实测 2828 B 里 2/3 是 notify/chat 的字段说明，变量树自己的字段一个都没解释）。
 *
 * 两条判据：
 *   · **只补本宿主真有的 key**（provider 名单），不按 schema 全量写 —— 写进去却永不出现的节
 *     等于对模型说谎（`facts` 在 diy2 就没有）；
 *   · **声明优先**：provider 自己给了 help 就用它（它可能比 zod 更准，或它的值不是 zod 形状）。
 */
function resolveHelps(
    providers: readonly ContextProvider[],
    schema: z.ZodObject<z.ZodRawShape>,
): Record<string, SchemaDoc> {
    const declared = helpsOf(providers);
    const missing = providers.filter((provider) => declared[provider.key] === undefined);
    // 全都声明了就别碰 zod（describeSchema 单次约 3ms，且它只是退路）
    if (missing.length === 0) return declared;
    const doc = describeSchema(schema);
    const out: Record<string, SchemaDoc> = { ...declared };
    for (const provider of missing) {
        const help = doc[provider.key];
        // `Record<string, unknown>` 的读出来是 `unknown`（可能是 null / 标量）：只有对象才是合法 `SchemaDoc`
        if (help !== null && typeof help === 'object') out[provider.key] = help as SchemaDoc;
    }
    return out;
}

export interface ContextSessionOptions<T extends z.ZodObject<z.ZodRawShape>> {
    /** 无状态提供器：每次 `provide()` 都给当前全量值 */
    readonly providers: readonly ContextProvider[];
    /**
     * 变量树契约（**必填**，`#18`）：机制层不再自带 diy 的房间契约 —— 谁的 schema
     * 谁给（房间宿主传 `globals-schema`，测试传自己的小契约）。
     */
    readonly schema: T;
    /** 静态前缀（identity / rules / guard…）：与信封拼成 system；只在 open 时参与 */
    readonly instructions?: string;
    /** 调用方持久化恢复的上一份快照；null / 缺省 = 首轮（第一个 step 不发增量） */
    readonly initialSnapshot?: DeltaSnapshot | null;
    /**
     * 调用方持久化恢复的上一份 system 信封（`help:` + `vars:`）。
     *
     * 重启后同段（help 未变、有顶格 `vars:`）直接逐字复用；只有 help 段变了才重建。
     */
    readonly initialSystem?: string;
    /** 呈现策略（缺省 `envelope-in-system`）；切换策略 = 换段 */
    readonly presentation: PresentationStrategy;
    /** 重启恢复：上次落盘的策略 / help 指纹 / 段首首条 user 消息（新策略下 system 可能为空） */
    readonly initialPresentation?: PresentationStrategy;
    readonly initialHelpSig?: string;
    readonly initialUser?: string | null;
    /**
     * **本轮有哪些单元**（增量粒度）——缺省 = 内置的静态名单。
     *
     * 为什么是个函数而不是数组（2026-12-13，`#18`）：map 型数据的单元是**从值里算出来的**
     * （一个 AGENTS.md 文件、一个挂载 key 一个单元），得等这一轮的值拿到才知道有哪些。
     * 投递（places）与增量比对（stepDelta）必须用**同一份**，否则“发出去的段落”和
     * “下一轮拿来比的单元”会对不上。
     */
    readonly units?: (globals: Record<string, unknown>) => readonly ContextPath[];
    /**
     * 变量化的静态段（u37）：顶层系统段（help 以外，如 conventions / context）的**当前值**。
     *
     * 它们与 vars 顶层键同域参与 updates diff；system 快照冻结在段首，之后变化走 updates。
     */
    readonly sections?: () => Record<string, unknown>;
}

export interface ContextOpenResult {
    /** 真正要发给模型的 system 原文（按呈现策略算：可能是信封 / 只剩 help / 空） */
    readonly system: string;
    /** 段首要附加的首条 user 消息（按呈现策略算；null = 没有） */
    readonly initialUser: string | null;
    /** 本段的呈现策略 */
    readonly presentation: PresentationStrategy;
    /** help 段指纹（含 prelude）；重启复用判据 */
    readonly helpSig: string;
    /** 这一次的变量树快照（落盘用） */
    readonly snapshot: DeltaSnapshot;
    /** 完整投递（含行号映射；观测 / 测试用） */
    readonly delivery: Delivery;
}

export interface ContextStepResult {
    /** 要追加到 user 消息的增量文本；**空串 = 这一步什么都没变，不要注入** */
    readonly user: string;
    /** null = 还没有可比的上一份快照（首轮 / 刚 reset） */
    readonly delta: StepDelta | null;
    /** 本步的变量树快照（`commit()` 后成为下一次比较的基准） */
    readonly snapshot: DeltaSnapshot;
}

export interface ContextSession {
    /** open 之后的 system（按呈现策略渲染）；open 之前是空串 */
    readonly system: string;
    /** open 之后的段首 user 消息（按呈现策略）；无 / 未 open = null */
    readonly initialUser: string | null;
    /** 当前段的呈现策略 */
    readonly presentation: PresentationStrategy;
    /** 当前段的 help 指纹 */
    readonly helpSig: string;
    /** 当前已提交的快照（模型已经看过的树）；null = 还没有 */
    readonly snapshot: DeltaSnapshot | null;
    open(): ContextOpenResult;
    step(): ContextStepResult;
    /** 预估下一步的增量（**不提交、不设 pending**）：预览 / 校验 API 用，之后真的 step 仍从同一 cursor 算 */
    preview(): ContextStepResult;
    commit(): void;
    reset(): void;
    /** 切换呈现策略（= 换段）：改策略并清段（下一次 open 按新策略重建） */
    setPresentation(strategy: PresentationStrategy): void;
    /** 记一条信号（只服务唤醒/UI + 给单元挂 causes；内容不进上下文） */
    signal(signal: ChangeSignal): void;
}

export function createContextSession<T extends z.ZodObject<z.ZodRawShape>>(
    opts: ContextSessionOptions<T>,
): ContextSession {
    let strategy: PresentationStrategy = opts.presentation;
    let system = '';
    let initialUser: string | null = null;
    let helpSig = '';
    let cursor: DeltaSnapshot | null = opts.initialSnapshot ?? null;
    let resumeSystem = opts.initialSystem ?? '';
    let resumePresentation = opts.initialPresentation;
    let resumeHelpSig = opts.initialHelpSig ?? '';
    let resumeInitialUser: string | null | undefined = opts.initialUser;
    let pending: DeltaSnapshot | null = null;
    /** 待本步使用的信号（step / preview 读；commit 清） */
    let pendingSignals: ChangeSignal[] = [];
    /**
     * help 是**常量**（provider 名单 + schema 都不变）：算一次就锁住。
     *
     * 必须锁住而不是每步现算：它是 system 段首的一部分，`step` 一旦算出不同的 help，
     * 就等于「组装这一步的 system 和真发出去那份不一样」。
     */
    const helps = resolveHelps(opts.providers, opts.schema);

    /** 现算一次全量（provider 无状态，值便宜；贵的只有 system 渲染，只发生在 open） */
    function assemble(): { delivery: Delivery; snapshot: DeltaSnapshot; units: readonly ContextPath[] | undefined } {
        const globals = assembleFromProviders(opts.providers, opts.schema as T);
        const asObject = globals as unknown as Record<string, unknown>;
        const units = opts.units?.(asObject);
        const extraSections = opts.sections?.() ?? {};
        const delivery = buildDelivery(asObject, helps, units, extraSections);
        return { delivery, snapshot: { tree: delivery.tree, sections: delivery.sections }, units };
    }

    return {
        get system() {
            return system;
        },
        get initialUser() {
            return initialUser;
        },
        get presentation() {
            return strategy;
        },
        get helpSig() {
            return helpSig;
        },
        get snapshot() {
            return cursor;
        },
        open() {
            const { delivery, snapshot } = assemble();
            const prelude = (opts.instructions ?? '').trim();
            const live = presentOpen({ strategy, prelude, delivery });
            /*
             * 重启恢复：同段（策略一致 + help 指纹一致）→ 逐字沿用上次的 system / 首条 user /
             * cursor（离开期间的变化走 user 增量）；否则新建段，全部取当前全量。
             * 老落盘（YAML 时代没存 presentation / helpSig）不再兼容：wire 格式变了（WIRE_VERSION）
             * 本来就得 rebaseline → 重建段。
             */
            /*
             * 重启恢复：同段复用判据（u37）——
             *   · 呈现策略一致 + 旧 system 是现行 JSON 信封（legacy YAML → 重建）；
             *   · 协议版本一致（`WIRE_VERSION` 变了 = 协议破坏性变更 → rebaseline 重建）；
             *   · **help 不再参与判据**：help / conventions 已变量化，变化走 updates（不换段）。
             */
            const sameVersion = cursor === null || cursor.tree.wireVersion === delivery.tree.wireVersion;
            // 非 all-in-first-user 策略的 system 必须是现行 JSON 信封（legacy YAML → 重建）
            const systemOk = strategy === 'all-in-first-user' || parseEnvelopeObject(resumeSystem) !== null;
            const reused =
                resumePresentation !== undefined &&
                resumePresentation === strategy &&
                systemOk &&
                (resumeSystem.trim() !== '' || strategy === 'all-in-first-user') &&
                sameVersion;
            if (reused) {
                system = resumeSystem;
                initialUser = resumeInitialUser ?? live.initialUser;
                helpSig = resumeHelpSig === '' ? live.helpSig : resumeHelpSig;
                if (cursor === null) cursor = snapshot;
            } else {
                system = live.system;
                initialUser = live.initialUser;
                helpSig = live.helpSig;
                cursor = snapshot;
            }
            resumeSystem = '';
            resumePresentation = undefined;
            resumeHelpSig = '';
            resumeInitialUser = undefined;
            pending = null;
            return { system, initialUser, presentation: strategy, helpSig, snapshot, delivery };
        },
        step() {
            const { snapshot, units } = assemble();
            // 用本轮算出的单元去比（缺省时 stepDeltaOf 自己退回静态名单）
            const delta = cursor === null ? null : stepDeltaOf(cursor, snapshot, units, pendingSignals);
            pending = snapshot;
            return { user: delta === null ? '' : delta.text, delta, snapshot };
        },
        preview() {
            const { snapshot, units } = assemble();
            const delta = cursor === null ? null : stepDeltaOf(cursor, snapshot, units, pendingSignals);
            return { user: delta === null ? '' : delta.text, delta, snapshot };
        },
        commit() {
            if (pending !== null) {
                cursor = pending;
                pending = null;
            }
            pendingSignals = [];
        },
        reset() {
            system = '';
            initialUser = null;
            helpSig = '';
            resumeSystem = '';
            resumePresentation = undefined;
            resumeHelpSig = '';
            resumeInitialUser = undefined;
            cursor = null;
            pending = null;
            pendingSignals = [];
        },
        setPresentation(next: PresentationStrategy) {
            strategy = next;
            // 策略是段的身份之一：换策略就是换段（不能段中改）→ 清段，下一次 open 重建
            system = '';
            initialUser = null;
            helpSig = '';
            resumeSystem = '';
            resumePresentation = undefined;
            resumeHelpSig = '';
            resumeInitialUser = undefined;
            cursor = null;
            pending = null;
            pendingSignals = [];
        },
        signal(signal: ChangeSignal) {
            pendingSignals = [...pendingSignals, signal];
        },
    };
}
