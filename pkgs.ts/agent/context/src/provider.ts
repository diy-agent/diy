// src/provider.ts
// 🎯 上下文树的**提供器机制**：provider 交出「某个根键的值」，机制层只负责拼与校验。
//
// ── 空壳判据（2026-11-05 用户裁）──
//   「context 本质是一个业务无关的上下文树机制 … 希望拆成机制 + 提供器形式，
//     即 context 本身就是一个空壳，只是提供插入 provider 的能力」。
//
// 所以本文件**不知道任何业务**：
//   · 没有 task / project / persona / facts 的概念
//   · 不管依赖怎么来（那是 provider 工厂闭包的事：`taskProvider(home, taskUri)`）
//   · 不管 diff（那是 projection 层的事，`renderedHash` / `DeliveryCursor`）
//   · 不管缓存与时间（需要就由 provider 工厂自己闭包一份，机制层不介入）
//
// 它只做三件事：
//   ① 按 key 把各 provider 的值拼成一棵树
//   ② 校验 key **全在契约内**（provider 加新键必须先改 schema —— 契约强制，不静默吃）
//   ③ 用 `AssembleGlobalsSchema` 校验形状（漂移栽在这，不在各 provider）

import type { z } from 'zod';

import type { SchemaDoc } from './schema/schema-doc.js';

/**
 * 一个上下文提供器。
 *
 * **无状态**是硬要求：每次 `provide()` 都必须给**当前全量值**，不许记「上次给了什么」——
 * 增量由 `projection` 用 `renderedHash` 算（`types.ts` 的 `DeliveryCursor`）。
 * provider 自己攒 diff 会和机制层打架（两处各算一份，必然分叉）。
 */
export interface ContextProvider {
    /** 树里的根键（与 `AssembleGlobalsSchema` 的顶层键一一对应） */
    readonly key: string;
    /**
     * 本节的**结构说明**（跟着本节的值一起走：`{ <key>: { help, vars } }`）——
     * 给模型看的「这节里有什么」。
     *
     * 形状就是 `SchemaDoc`（`{ desc, type, 子字段… }`）—— **中性结构**，
     * 谁生成都行：zod 派生 / 手写 / 从样例推。机制层不关心它从哪来。
     *
     * 可以是函数（每步现算）——help 怎么变是 provider 自己的事（2026-12-27 用户裁）；
     * 但只要变，它会进 system 的变量化内容（`updates.help`），不会重写 system。
     *
     * 缺省 = 本节不出 help 键（模型看不到它的结构，等于黑盒变量）。
     */
    readonly help?: SchemaDoc | (() => SchemaDoc | undefined);
    /** 交当前值；`undefined` / `null` 都表示「本节缺席」（信封渲染时整段不出现） */
    provide(): unknown;
}

/** 契约允许的顶层键（从 schema 推导，不手抄 —— 加键只需改 schema） */
function allowedKeysOf(schema: z.ZodObject<z.ZodRawShape>): ReadonlySet<string> {
    return new Set(Object.keys(schema.shape));
}

/**
 * 找出「provider 给了、zod 解析后会静默删掉」的字段（点分路径；`a.b` / `items[0].x`）。
 *
 * 判据：拿 zod 的解析结果 parsed 对照 provider 原值 raw 递归走 ——
 *   · raw 有、parsed 没有（且 raw 的值不是 `undefined`：显式 undefined 视同缺席）⇒ 未声明字段
 *   · 数组按位比，对象按键比；`z.unknown()` 这类原样返回的值 raw === parsed，直接短路
 *
 * 为什么在 parse **之后**查：只认 zod 的解析结果才知道「契约到底声明了哪些字段」——
 * 自己再读一遍 zod schema 的 shape 必然漏掉 `.optional()` / record / 嵌套的解包。
 */
function undeclaredFieldsOf(raw: unknown, parsed: unknown, path: string): string[] {
    if (raw === undefined || raw === parsed || raw === null || typeof raw !== 'object') return [];
    if (Array.isArray(raw)) {
        if (!Array.isArray(parsed)) return [];
        const out: string[] = [];
        for (let i = 0; i < raw.length && i < parsed.length; i++) {
            out.push(...undeclaredFieldsOf(raw[i], parsed[i], `${path}[${i}]`));
        }
        return out;
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return [];
    const parsedObj = parsed as Record<string, unknown>;
    const out: string[] = [];
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
        if (value === undefined) continue;
        const next = path === '' ? key : `${path}.${key}`;
        if (!(key in parsedObj)) out.push(next);
        else out.push(...undeclaredFieldsOf(value, parsedObj[key], next));
    }
    return out;
}

/**
 * 按 provider 列表拼一棵树并校验。
 *
 * 三种失败都**直接抛**（不静默降级）：
 *   · 未知 key —— provider 加了契约里没有的键（说明它和契约漂移了）
 *   · 形状不对 —— `AssembleGlobalsSchema` 校验失败
 *   · **未声明字段** —— provider 的值里有契约没声明的字段（Work #326 u1）
 *
 * 为什么不吞：上下文一旦静默少一节，模型就少了规则/知识，且**没有任何地方会报错**——
 * 这类漂移只能靠抛错暴露（宁可发不出去，也不发一份残缺的 system）。
 *
 * 为什么「未声明字段」要单独查：`z.object` 默认**静默 strip** 未声明的键 —— 形状校验
 * 照样通过，多给的字段却凭空消失（实测：`works[].steps` 真产出、契约忘声明 ⇒ 模型
 * 永远看不到它，也没人报错）。判据见 `undeclaredFieldsOf()`。
 *
 * 同 key 后注册的覆盖先注册的：允许装配方用「兜底 provider + 覆盖 provider」的模式。
 */
export function assembleFromProviders<T extends z.ZodObject<z.ZodRawShape>>(
    providers: readonly ContextProvider[],
    schema: T,
): z.infer<T> {
    const allowed = allowedKeysOf(schema);
    const tree: Record<string, unknown> = {};
    for (const provider of providers) {
        if (!allowed.has(provider.key)) {
            throw new Error(
                `上下文 provider 的 key "${provider.key}" 不在契约里（允许：${[...allowed].join(' / ')}）` +
                    ' —— 加新键请先改对应的 schema',
                { cause: { code: 'context/unknown-key' } },
            );
        }
        const value = provider.provide();
        // `undefined` / `null` = 本节缺席（信封渲染时整段不出现）；直接跳过，不往树里塞键。
        // `null` 也要跳过：可选节的上游常常用 `null` 表达「没有」（`chat?: X | null`），
        // 而 schema 里没有哪个键允许 null —— 塞进去必然 parse 失败，语义上它和 undefined 是一回事。
        if (value === undefined || value === null) continue;
        tree[provider.key] = value;
    }
    const parsed = schema.parse(tree) as z.infer<T>;
    const undeclared = undeclaredFieldsOf(tree, parsed, '');
    if (undeclared.length > 0) {
        throw new Error(
            `上下文 provider 的值里有契约未声明的字段：${undeclared.join(' / ')}` +
                ' —— 要么改 zod 契约声明它、要么从 provider 删掉（zod 静默 strip，不能当校验通过）',
            { cause: { code: 'context/unknown-field', fields: undeclared } },
        );
    }
    return parsed;
}

/**
 * 收集各 provider 的结构说明（拼成一棵 `SchemaDoc`，与 `AssembleGlobalsSchema` 派生的形状一致）。
 *
 * 为什么单独一个函数、而不是让 `assembleFromProviders` 一起返回：
 * 值树（每轮变）与 help（几乎不变）的生命周期不同 —— 前者每轮重算，后者进 system 段首快照。
 * 分开取，调用方才能按需缓存 help。
 */
export function helpsOf(providers: readonly ContextProvider[]): Record<string, SchemaDoc> {
    const helps: Record<string, SchemaDoc> = {};
    for (const provider of providers) {
        const declared = typeof provider.help === 'function' ? provider.help() : provider.help;
        if (declared !== undefined) helps[provider.key] = declared;
    }
    return helps;
}
