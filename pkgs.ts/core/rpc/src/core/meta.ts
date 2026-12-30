/**
 * meta.ts — 第2层：Procedure 元信息类型 + handler 类型推导 + zod 校验
 *
 * 作为第2层的一部分（与 ServerBinding/ClientBinding 端口、各具体绑定同层）：
 *   - ProcedureMeta 描述一个 RPC 过程的 schema（input/output/chunk + stream mode）
 *   - _HandlerForProc 从 meta 推导 handler 签名（收 { input, meta, stream?, signal }）
 *   - _validateInput 做 zod 校验（ZodError → INVALID_ARGUMENT）
 * ServerBinding 用这些类型实现强类型注册（on(meta, handler)）；第3层（index.ts）import 本文件。
 */

import { z } from 'zod';
import type { StreamHandle } from './types.js';
import { toRpcError } from './error.js';
import type { CallContext, WireFieldSpec } from './context.js';

/**
 * 从 ProcedureMeta 的类型参数推导 handler 签名（四模式统一带 signal：调用级协作取消，任务 185）。
 * `ctx` 由建这个节点的 RpcSchema 工厂决定（`RpcSchema.of(...)` / `.with(...)` 链累积出来的类型）。
 */
type HandlerFor<TIn, TOut, TChIn, TChOut, TMode, TCtx> = TMode extends 'unary'
  ? (opts: { input: TIn; ctx: TCtx; signal: AbortSignal }) => TOut | Promise<TOut>
  : TMode extends 'server'
    ? (opts: { input: TIn; ctx: TCtx; signal: AbortSignal }) => AsyncGenerator<TOut>
    : TMode extends 'client'
      ? (opts: {
          input: TIn;
          ctx: TCtx;
          stream: StreamHandle<TChIn>;
          signal: AbortSignal;
        }) => TOut | Promise<TOut>
      : TMode extends 'bidi'
        ? (opts: {
            input: TIn;
            ctx: TCtx;
            stream: StreamHandle<TChIn>;
            signal: AbortSignal;
          }) => AsyncGenerator<TChOut>
        : never;

/** 从 ProcedureMeta 类型参数推导 handler 签名（供 on() / onForward 使用） */
/** @internal */
export type _HandlerForProc<T> =
  T extends ProcedureMeta<
    infer TIn,
    infer TOut,
    infer TChIn,
    infer TChOut,
    infer TMode,
    infer TCtx,
    any,
    any
  >
    ? HandlerFor<TIn, TOut, TChIn, TChOut, TMode, TCtx>
    : never;

// ═══════════════════════════════════════════════════
//  ProcedureMeta — 元信息形式（半完成态）
// ═══════════════════════════════════════════════════

export interface ProcedureMeta<
  TIn = unknown,
  TOut = unknown,
  TChIn = never,
  TChOut = never,
  TMode extends string = 'unary',
  TCtx extends object = CallContext,
  TDerived extends object = {},
  TBase extends object = CallContext,
> {
  readonly _type: 'procedure';
  readonly _input: TIn;
  readonly _output: TOut;
  readonly _chunkIn: TChIn;
  readonly _chunkOut: TChOut;
  readonly _streamMode: TMode;
  /** 类型位：这个 procedure 的 handler 看到的 ctx 类型（由建它的 RpcSchema 工厂决定） */
  readonly _ctx?: TCtx;
  /** 类型位：本节点沿 `.with()` 声明的派生字段（给 server.use 的 context 推导用） */
  readonly _derived?: TDerived;
  /** 类型位：基础（wire）ctx 类型 —— 客户端 context 处理器返回它 */
  readonly _baseCtx?: TBase;
  /** 运行时：wire 字段规格（gate 用 header 解析出 ctx 初值） */
  readonly _ctxWire?: readonly WireFieldSpec[];
  /** 运行时：派生字段名（按 `.with()` 链序，server 按此顺序跑 provider） */
  readonly _ctxDerived?: readonly string[];
  inputSchema?: z.ZodType<TIn>;
  outputSchema?: z.ZodType<TOut>;
  chunkInSchema?: z.ZodType<TChIn>;
  chunkOutSchema?: z.ZodType<TChOut>;
  /** 命令描述（父命令与叶子命令统一） */
  desc?: string;
  /**
   * 命令**别名**（用户敲的另一种写法，替换本段名字）：`alias: 'ls'` ⇒ `task list` 也可敲 `task ls`。
   * 数组 = 多个别名。声明在命令自己身上（##518），不集中到 CLI 配置表里 ——
   * 改名与命令放一起，才不会「表里有一条、代码里找不到」。
   */
  alias?: string | readonly string[];
  /** **弃用**：用别名时可提示「已改名，请用 <deprecated>」（值是新的命令段，空格分隔） */
  deprecated?: string;
  /** 单行简介 = desc 首行（命令列表/父命令列表里展示）。_makeMeta 创建时从 desc 提取。 */
  title?: string;
  /**
   * 父命令的子命令容器（可选）。有 children = 父命令（可下钻子命令，无 call），
   * 无 children = 叶子命令（可执行）。二者统一为 ProcedureMeta，desc 字段一致。
   */
  children?: _Router;
  /**
   * 方法全名（相对路径，如 'math.add'）。由 router() 包裹时遍历回写（父命令 group 与叶子都有）；
   * router() 回写完整全名（如 'diy.app.task.create'）。
   * 裸对象（未经 router()）无此字段。
   */
  readonly name?: string;
}

/** @internal */
export type _AnyProcedureMeta = ProcedureMeta<any, any, any, any, any, any, any, any>;

/** @internal */
export interface _Router {
  [key: string]: _AnyProcedureMeta | _Router;
}

// ═══════════════════════════════════════════════════
//  zod 校验
// ═══════════════════════════════════════════════════

/** 校验 input：zod parse 失败 → INVALID_ARGUMENT（非 INTERNAL） */
/** @internal */
export function _validateInput(def: _AnyProcedureMeta, input: unknown): unknown {
  if (!def.inputSchema) return input;
  try {
    return def.inputSchema.parse(input);
  } catch (e) {
    throw toRpcError(e); // ZodError → INVALID_ARGUMENT
  }
}
