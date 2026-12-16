// _schema-summary.ts —— 把 procedure 的 zod schema 摊成**给模型看的一行签名**。
//
// 为什么需要它：`apiHelp()` 清单原先只有 `{path, desc, mode}` —— 模型知道有哪些方法，
// 却不知道要传什么参数（实测：52 个方法、10 道题，带参数前正确率 5/20，全部错在"缺 id"）。
// schema 一直在 meta 上（`_makeMeta` 存、`_flattenRouter` 原样返回），只是没人取。
//
// 为什么是**签名**而不是 JSON Schema / d.ts（2026-12-01 实测，见
// ~/.diy2/docs-archive/plans/2026-12-01-apihelp-format-bench.md）：
//   · `z.toJSONSchema` 出来是给机器校验的（minLength / pattern / $defs…），投给模型白烧 token
//   · d.ts 只有类型、没有 `desc`（模型是靠 desc 判断"该不该用"），且要构建期快照 → 会漂移
//   · 签名行：52 个方法 4564 B，两个模型各 20/20；表格 7280 B、弱模型 18/20
//
// 边界：**只给类型与必填**，字段说明取 zod `.describe()`（没有就空，不许现编）。

import { z } from 'zod';

/** 一个入参字段的摘要（类型 + 是否必填 + 说明） */
export interface FieldSummary {
    readonly name: string;
    /** TS 风格的短类型名：`string` / `number` / `'a'|'b'` / `T[]` / `{…}` */
    readonly type: string;
    readonly required: boolean;
    /** 取自 `zod .describe()`；没写就是空串 */
    readonly desc: string;
    /**
     * 子字段（只有**详情视图**会填、且只展开一层）。
     *
     * 为什么需要：`attachment.get({ ref })` 的 ref 是 8 个必填字段的对象 —— 只写 `{…}` 等于
     * 没说清要传什么，模型只能拿 `attachment.put` 的返回值原样塞（这恰好也是正确用法，但
     * 构造 ref 的场景就抓瞎了）。
     */
    readonly children?: readonly FieldSummary[];
}

/** 内联展开对象的上限：超过就折成 `{…}`（详情走 `apiHelp('某方法')`） */
const MAX_INLINE_FIELDS = 4;

/**
 * 读 zod 包装器的内部字段。
 *
 * 为什么不用公开属性：zod 4 的 `ZodOptional` / `ZodDefault` / `ZodNullable` 在**类型**上没有
 * `innerType`（只有 `_zod.def.innerType`），record 的 `valueType` / array 的 `element` 同理。
 * 直接写 `s.innerType` 是编译错误（运行时倒是有）—— 所以统一从一处断言，别在每行各写一遍。
 */
function internalsOf(schema: z.ZodType): {
    innerType?: z.ZodType;
    valueType?: z.ZodType;
    element?: z.ZodType;
    options?: readonly z.ZodType[];
    value?: unknown;
} {
    const def = (schema as unknown as { _zod?: { def?: Record<string, unknown> } })._zod?.def ?? {};
    return def as {
        innerType?: z.ZodType;
        valueType?: z.ZodType;
        element?: z.ZodType;
        options?: readonly z.ZodType[];
        value?: unknown;
    };
}

/**
 * 是否「可以不传」。
 *
 * ⚠️ 不能用 `safeParse(undefined).success` 判：`z.unknown()` / `z.any()` 接受 undefined，
 * 那样 `asks.answer` 的 `answer: z.unknown()` 会被说成可选（实测踩到 —— 清单里写成 `answer?`，
 * 模型就真敢不传，然后在服务端炸）。判据必须是「包了没包 `.optional()` / `.default()`」。
 */
function optionalOf(schema: z.ZodType): boolean {
    if (schema instanceof z.ZodOptional || schema instanceof z.ZodDefault) return true;
    // `.nullable()` 不是可选：null 是一个值，缺省是另一回事
    if (schema instanceof z.ZodNullable) return false;
    // 透传包装（pipe / readonly / prefault…）里的不算
    const inner = internalsOf(schema).innerType;
    return inner !== undefined && inner !== schema ? optionalOf(inner) : false;
}

function quoteValues(values: readonly string[]): string {
    if (values.length === 0) return 'string';
    // 枚举值多的时候只列前 6 个：清单是"够不够用"的检索面，不是完整契约
    const head = values.slice(0, 6).map((v) => `'${v}'`);
    return values.length > 6 ? `${head.join('|')}|…` : head.join('|');
}

/**
 * zod → TS 风格的短类型名（递归，`depth` 兜住嵌套与自引用）。
 *
 * `depth >= 1` 的对象折成 `{…}`：清单里塞三层嵌套没有信息增量（模型要的是"这个位置放什么"），
 * 却会让一行签名爆到 200 字符。需要完整形状时取详情（`apiHelp('attachment.get')`）。
 */
export function typeNameOf(schema: z.ZodType | undefined, depth = 0): string {
    if (schema === undefined) return 'any';
    const s = schema as z.ZodType & { innerType?: z.ZodType };
    if (s instanceof z.ZodOptional) return typeNameOf(internalsOf(s).innerType, depth);
    if (s instanceof z.ZodDefault) return typeNameOf(internalsOf(s).innerType, depth);
    if (s instanceof z.ZodNullable) return `${typeNameOf(internalsOf(s).innerType, depth)}|null`;
    if (s instanceof z.ZodString) return 'string';
    if (s instanceof z.ZodNumber) return 'number';
    if (s instanceof z.ZodBigInt) return 'bigint';
    if (s instanceof z.ZodBoolean) return 'boolean';
    if (s instanceof z.ZodDate) return 'Date';
    if (s instanceof z.ZodAny || s instanceof z.ZodUnknown) return 'any';
    if (s instanceof z.ZodLiteral) {
        const v = internalsOf(s).value;
        return typeof v === 'string' ? `'${v}'` : JSON.stringify(v);
    }
    if (s instanceof z.ZodEnum) return quoteValues((s as z.ZodEnum).options as string[]);
    if (s instanceof z.ZodArray) {
        const inner = typeNameOf(internalsOf(s).element, depth + 1);
        return inner.includes('|') ? `(${inner})[]` : `${inner}[]`;
    }
    if (s instanceof z.ZodRecord) {
        return `Record<string, ${typeNameOf(internalsOf(s).valueType, depth + 1)}>`;
    }
    if (s instanceof z.ZodUnion) {
        const opts = internalsOf(s).options;
        if (opts === undefined) return 'unknown';
        return opts.map((o) => typeNameOf(o, depth + 1)).join('|');
    }
    if (s instanceof z.ZodObject) {
        if (depth >= 1) return '{…}';
        const shape = (s as z.ZodObject).shape as Record<string, z.ZodType>;
        const keys = Object.keys(shape);
        if (keys.length === 0) return '{}';
        if (keys.length > MAX_INLINE_FIELDS) return '{…}';
        return `{${keys.map((k) => `${k}${optionalOf(shape[k]!) ? '?' : ''}: ${typeNameOf(shape[k], depth + 1)}`).join(', ')}}`;
    }
    if (s instanceof z.ZodLazy) return '{…}';
    return 'unknown';
}

/**
 * 入参字段表（保序 = 声明序）；非 object schema / 无 schema → 空数组。
 *
 * `depth`：0 = 只列这一层（清单用）；1 = 对象字段再向下展开一层子字段（详情视图用）。
 */
export function fieldsOf(schema: z.ZodType | undefined, depth = 0): FieldSummary[] {
    if (schema === undefined || !(schema instanceof z.ZodObject)) return [];
    const shape = schema.shape as Record<string, z.ZodType>;
    return Object.entries(shape).map(([name, field]) => {
        const bare = unwrapForFields(field);
        const children =
            depth >= 1 && bare instanceof z.ZodObject ? fieldsOf(bare, depth - 1) : undefined;
        return {
            name,
            type: typeNameOf(field),
            required: !optionalOf(field),
            desc: field.description ?? '',
            ...(children === undefined || children.length === 0 ? {} : { children }),
        };
    });
}

/** 剥掉 optional / default / nullable / array 外壳，拿到里层 schema（用于判断"能不能展开子字段"） */
function unwrapForFields(schema: z.ZodType, depth = 0): z.ZodType {
    if (depth > 8) return schema;
    if (schema instanceof z.ZodOptional || schema instanceof z.ZodDefault || schema instanceof z.ZodNullable) {
        const inner = internalsOf(schema).innerType;
        return inner === undefined ? schema : unwrapForFields(inner, depth + 1);
    }
    if (schema instanceof z.ZodArray) {
        const el = internalsOf(schema).element;
        return el === undefined ? schema : unwrapForFields(el, depth + 1);
    }
    return schema;
}

/**
 * 一行签名，**对象字面量形式**：`{ id: string, text?: string }`（无参数 → `{}`）。
 *
 * ⚠️ 必须带花括号。写成参数列表 `post(id: string, text: string)` 实测会被模型当成**位置参数**调
 * （`api.chat.post('chat-x','hello','bot-abc')` → zod 报 "expected object, received string"）——
 * RPC 永远是**一个对象入参**，签名就得长得像对象。
 */
export function signatureOf(schema: z.ZodType | undefined): string {
    const fields = fieldsOf(schema);
    if (fields.length === 0) return '{}';
    return `{ ${fields.map((f) => `${f.name}${f.required ? '' : '?'}: ${f.type}`).join(', ')} }`;
}

/**
 * 返回形状的一行摘要。
 *
 * ⚠️ `z.unknown()` 必须说成 `any` / "无约束"，**不能**落成 `object`：
 * 协议层 52/52 的出参都是 `z.unknown()`（`api.ts` 顶注释：领域对象不重复定义 zod），
 * 翻成 `object` 会让模型以为"返回一个空对象"。这是 ##53 实测踩到的坑。
 */
export function returnSummaryOf(schema: z.ZodType | undefined): string {
    if (schema === undefined) return 'any（无约束）';
    if (schema instanceof z.ZodUnknown || schema instanceof z.ZodAny) return 'any（无约束）';
    return typeNameOf(schema);
}
