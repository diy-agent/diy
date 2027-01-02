/**
 * context.ts — 调用上下文（ctx）的字段定义与解析
 *
 * 一次调用的上下文（ctx）分**两类字段**：
 *   · wire     —— 线上的 header 里带的可序列化小值（requestId / botId / chatId / jwt…）。
 *                 客户端 context 处理器填、随信封 header 传给服务端；gate 用 zod 把 header 解析成 ctx 初值。
 *   · 派生     —— 服务端算出来的对象（user: User、room: Room…）。由 server.use 的 `context` provider 算，
 *                 按 procedure 的 `.with()` 链顺序执行（后面的能依赖前面的）。
 *
 * ctx 的类型由 schema 工厂承载（`RpcSchema.of(ctxSpec)` 的泛型，见 rpc.ts）：
 *   · `defineContext<CallContext>({ requestId: ctxField(z.string().optional()), … })` —— 基础 wire 字段
 *   · `factory.with(derivedField<User>('user'))` —— 扩展一层派生字段（返回新工厂，原工厂不变）
 *
 * 用途见 test/ctx.test.ts（单处定义、强类型 ctx 的端到端用例）。
 */

import { z } from 'zod';
import { RpcError } from './error.js';

/** 基础调用上下文：库缺省的 ctx 类型（`RpcSchema.unary` 等静态工厂的 TCtx）。字段全是 wire（可选） */
export interface CallContext {
  readonly requestId?: string;
  readonly botId?: string;
  readonly chatId?: string;
}

// ═══════════════════════════════════════════════════
//  字段定义
// ═══════════════════════════════════════════════════

/** 一个 wire 字段定义（用于 `defineContext<TCtx>({ key: ctxField(schema) })`；名字 = 对象的 key） */
export interface CtxField<T> {
  readonly _t?: T;
  readonly schema: z.ZodType<T>;
}

/** 声明一个 wire 字段：值从 header 来、过 zod 校验（TTY 类型 = zod 输出类型） */
export function ctxField<T>(schema: z.ZodType<T>): CtxField<T> {
  return { schema };
}

/** 运行时的 wire 字段规格（meta 上记的，gate 用它把 header 解析成 ctx 初值） */
export interface WireFieldSpec {
  readonly name: string;
  /** 有 = wire 字段，从 header 同名字段取值；没有 = 仅类型承载 */
  readonly schema: z.ZodTypeAny;
}

/** `defineContext` 的产物：带 ctx 类型的 wire 字段规格 */
export interface ContextSpec<TCtx extends object> {
  readonly _t?: TCtx;
  readonly wire: readonly WireFieldSpec[];
}

/**
 * 定义基础 ctx（wire 字段）：键 = header 上的字段名，值 = 该字段的 zod schema。
 *
 * ```ts
 * const baseContext = defineContext<CallContext>({
 *   requestId: ctxField(z.string().optional()),
 *   botId: ctxField(z.string().optional()),
 * });
 * ```
 */
export function defineContext<TCtx extends object>(fields: {
  [K in keyof TCtx]-?: CtxField<TCtx[K]>;
}): ContextSpec<TCtx> {
  const wire: WireFieldSpec[] = [];
  for (const [name, field] of Object.entries(fields as Record<string, CtxField<unknown>>)) {
    wire.push({ name, schema: field.schema });
  }
  return { wire };
}

/**
 * 一个服务端派生字段的**类型载体**（用于 `factory.with('name', derivedField<T>())`）。
 * 只有类型，无运行时内容 —— 值由 server.use 的 `context[name]` provider 算出来。
 *
 * 为什么拆成两个参数（`.with('name', derivedField<T>())`）：TS 不支持部分类型参数推断——
 * `derivedField<T>('name')` 那样写时 name 会退化成 `string`，派生字段的键就丢了。
 */
export interface DerivedField<T = unknown> {
  readonly _t?: T;
}

/** 声明一个派生字段的类型：值由 server.use 的 `context[name]` provider 算出来 */
export function derivedField<T = unknown>(): DerivedField<T> {
  return {};
}

/** 库缺省的基础上下文规格（wire 字段全是可选：老客户端不带 header 也能调） */
export const baseContext: ContextSpec<CallContext> = defineContext<CallContext>({
  requestId: ctxField(z.string().optional()),
  botId: ctxField(z.string().optional()),
  chatId: ctxField(z.string().optional()),
});

// ═══════════════════════════════════════════════════
//  provider
// ═══════════════════════════════════════════════════

/** provider 拿到的参数（`ctx` = 到目前为止已算出的 wire + 前面的派生字段） */
export interface CtxProviderArgs<TCtx extends object = Record<string, unknown>> {
  readonly ctx: Readonly<TCtx>;
  /** 这次调用的入参（**已过该节点的 zod 校验**；跨方法共用的 provider 静态类型是 unknown） */
  readonly input: unknown;
  /** 方法全名（如 `diy.chat.send`） */
  readonly path: string;
  /** 调用级取消信号（客户端取消 / 断开） */
  readonly signal: AbortSignal;
}

/** 一个派生字段的 provider（`T` = 该字段类型） */
export type CtxProvider<T = unknown, TCtx extends object = Record<string, unknown>> = (
  args: CtxProviderArgs<TCtx>,
) => T | Promise<T>;

// ═══════════════════════════════════════════════════
//  header → ctx（wire 部分）
// ═══════════════════════════════════════════════════

/**
 * 把信封 header 按 wire 字段的 schema 解析成 ctx 初值。
 *
 * 校验失败抛 `INVALID_ARGUMENT`（带字段名）；schema 是可选的（z.string().optional()）⇒ 缺省过。
 * @internal
 */
export function _parseWireCtx(
  wire: readonly WireFieldSpec[] | undefined,
  header: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const ctx: Record<string, unknown> = {};
  if (!wire) return ctx;
  for (const field of wire) {
    const parsed = field.schema.safeParse(header?.[field.name]);
    if (!parsed.success) {
      throw new RpcError(
        'INVALID_ARGUMENT',
        `context 字段 "${field.name}" 非法：${parsed.error.message}`,
      );
    }
    if (parsed.data !== undefined) ctx[field.name] = parsed.data;
  }
  return ctx;
}
