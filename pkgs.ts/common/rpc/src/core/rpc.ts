/**
 * rpc/index.ts — 第3层 RPC：声明式 Procedure 定义 + 服务端/客户端入口
 *
 * 第2层（meta.ts + server-binding.ts + tree.ts + ServerBinding 绑定）提供 meta 类型、router 树工具
 * 与强类型端口；本文件在其上提供：
 *   - RpcSchema 定义工厂（纯定义，handler 由调用方 binding.on 绑定）
 *   - router 组合工具（回写 meta.name）
 *   - ServerBinding 注册入口（on(meta, handler) / onForward）
 *   - createTypedClient 客户端入口
 *
 * 依赖方向：index(第3层) → meta/tree/server-binding(第2层) → transport(第1层)，无循环、分层不倒置。
 */

import { z } from 'zod';
import { type ProcedureMeta, type _Router, type _AnyProcedureMeta } from './meta.js';
import {
  baseContext,
  type CallContext,
  type ContextSpec,
  type DerivedField,
  type WireFieldSpec,
} from './context.js';

// ═══════════════════════════════════════════════════
//  RpcSchema 配置类型（纯定义，无 call）
// ═══════════════════════════════════════════════════

/** @internal */
export interface _RpcSchemaUnaryConfig<TSchema extends Record<string, z.ZodTypeAny>, TOutput> {
  desc?: string;
  /** 命令别名（##518）：声明在命令自己身上，如 `alias: "ls"` ⇒ 用户也可敲 `traffic ls` */
  alias?: string | readonly string[];
  /** 弃用提示：值是新的命令段（空格分隔） */
  deprecated?: string;
  input: TSchema;
  output: z.ZodType<TOutput>;
  /** 父命令的子命令容器（可选）。有 children = 父命令 */
  children?: _Router;
}

/** @internal */
export interface _RpcSchemaServerStreamConfig<
  TSchema extends Record<string, z.ZodTypeAny>,
  TOutput,
> {
  desc?: string;
  input: TSchema;
  output: z.ZodType<TOutput>;
  children?: _Router;
}

/** @internal */
export interface _RpcSchemaClientStreamConfig<
  TSchema extends Record<string, z.ZodTypeAny>,
  TChunk,
  TOutput,
> {
  desc?: string;
  input: TSchema;
  chunkIn: z.ZodType<TChunk>;
  output: z.ZodType<TOutput>;
  children?: _Router;
}

/** @internal */
export interface _RpcSchemaBidiStreamConfig<
  TSchema extends Record<string, z.ZodTypeAny>,
  TChunkIn,
  TChunkOut,
> {
  desc?: string;
  input: TSchema;
  chunkIn: z.ZodType<TChunkIn>;
  chunkOut: z.ZodType<TChunkOut>;
}

/** @internal */
export interface _RpcSchemaGroupConfig {
  /** 父命令描述 */
  desc?: string;
  /** 命令别名（##518）：如 `traffic` 也可敲 `tr` */
  alias?: string | readonly string[];
  /** 弃用提示：值是新的命令段（空格分隔） */
  deprecated?: string;
  /** 子命令容器 */
  children: _Router;
}

// ═══════════════════════════════════════════════════
//  RpcSchema — 纯定义工厂（返回 ProcedureMeta，无 call）
// ═══════════════════════════════════════════════════

/**
 * 带 ctx 类型的 schema 工厂（`RpcSchema.of(ctxSpec)` 的返回值）。
 *
 * 和静态 `RpcSchema.unary(...)` 的区别：工厂**实例**带着 ctx 类型 `TCtx`，它产出的每个节点
 * （`ProcedureMeta`）也就带上这个 ctx —— handler 的 `opts.ctx` 自动是这个类型。
 *
 * ```ts
 * const base = RpcSchema.of(defineContext<CallContext>({ chatId: ctxField(z.string().optional()) }));
 * const withRoom = base.with('room', derivedField<Room>());   // 新工厂：ctx & { room: Room }
 * const api = base.group({ children: { list: base.unary(...), get: withRoom.unary(...) } });
 * ```
 */
export class RpcSchemaFactory<
  TBase extends object = CallContext,
  TDerived extends object = {},
> {
  constructor(
    private readonly _wire: readonly WireFieldSpec[],
    private readonly _derived: readonly string[],
  ) {}

  /** 挂上 ctx 需求（运行时字段：gate 用 `_ctxWire` 解析 header，用 `_ctxDerived` 依次跑 provider） */
  private _attach(meta: any): any {
    meta._ctxWire = this._wire;
    meta._ctxDerived = this._derived;
    return meta;
  }

  /**
   * 扩展一层 **server 派生** ctx 字段，返回新工厂（原工厂不变）。
   *
   * 生成的节点要求 ctx 里有 `name: T`；server.use 的 `context[name]` provider 负责算它。
   * 例：`const withRoom = base.with('room', derivedField<Room>());`
   */
  with<T, const N extends string>(
    name: N,
    _field: DerivedField<T>,
  ): RpcSchemaFactory<TBase, TDerived & Record<N, T>> {
    const derived = this._derived.includes(name) ? this._derived : [...this._derived, name];
    return new RpcSchemaFactory<TBase, TDerived & Record<N, T>>(this._wire, derived);
  }

  unary<const TSchema extends Record<string, z.ZodTypeAny>, TOutput>(
    config: _RpcSchemaUnaryConfig<TSchema, TOutput>,
  ): ProcedureMeta<
    { [K in keyof TSchema]: z.output<TSchema[K]> },
    TOutput,
    never,
    never,
    'unary',
    TBase & TDerived,
    TDerived,
    TBase
  > {
    return this._attach(_makeMeta(config, 'unary', z.object(config.input), config.output));
  }

  serverStream<const TSchema extends Record<string, z.ZodTypeAny>, TOutput>(
    config: _RpcSchemaServerStreamConfig<TSchema, TOutput>,
  ): ProcedureMeta<
    { [K in keyof TSchema]: z.output<TSchema[K]> },
    TOutput,
    never,
    TOutput,
    'server',
    TBase & TDerived,
    TDerived,
    TBase
  > {
    return this._attach(_makeMeta(config, 'server', z.object(config.input), config.output));
  }

  clientStream<const TSchema extends Record<string, z.ZodTypeAny>, TChunk, TOutput>(
    config: _RpcSchemaClientStreamConfig<TSchema, TChunk, TOutput>,
  ): ProcedureMeta<
    { [K in keyof TSchema]: z.output<TSchema[K]> },
    TOutput,
    TChunk,
    never,
    'client',
    TBase & TDerived,
    TDerived,
    TBase
  > {
    return this._attach(
      _makeMeta(config, 'client', z.object(config.input), config.output, config.chunkIn),
    );
  }

  bidiStream<const TSchema extends Record<string, z.ZodTypeAny>, TChunkIn, TChunkOut>(
    config: _RpcSchemaBidiStreamConfig<TSchema, TChunkIn, TChunkOut>,
  ): ProcedureMeta<
    { [K in keyof TSchema]: z.output<TSchema[K]> },
    TChunkOut,
    TChunkIn,
    TChunkOut,
    'bidi',
    TBase & TDerived,
    TDerived,
    TBase
  > {
    return this._attach(
      _makeMeta(
        config,
        'bidi',
        z.object(config.input),
        undefined,
        config.chunkIn,
        config.chunkOut,
      ),
    );
  }

  /**
   * 纯父命令工厂：只有 desc + children，无 input/output（不可执行，仅承载子命令与描述）。
   * _streamMode 标记为 'group'，buildRouteTree 据此识别为父命令节点。
   */
  group<const TChildren extends _Router>(
    config: _RpcSchemaGroupConfig & { children: TChildren },
  ): ProcedureMeta<
    unknown,
    unknown,
    never,
    never,
    'group',
    TBase & TDerived,
    TDerived,
    TBase
  > &
    TChildren {
    const meta = _makeMeta(config, 'group');
    // **自己摊平**（2026-11-06）：以前靠 `router()` 末尾调 `_flattenChildren`，
    // 于是 group 单独存在时 `g.add` 是 undefined —— 只有被 router 包过才能写 `apiDef.a.b.c`。
    //
    // ⚠️ `_flattenChildren(node)` 摊平的是 **node 的子节点**，不含 node 自己 ——
    // 所以这里要先亲手摊平自己的 children，再递归处理子节点。
    if (config.children !== undefined) {
      for (const [k, v] of Object.entries(config.children)) {
        (meta as any)[k] = v;
      }
    }
    _flattenChildren(meta as unknown as _Router);
    this._attach(meta);
    return meta as ProcedureMeta<
      unknown,
      unknown,
      never,
      never,
      'group',
      TBase & TDerived,
      TDerived,
      TBase
    > &
      TChildren;
  }
}

/** 缺省上下文工厂（TCtx = CallContext）：静态 `RpcSchema.unary(...)` 等的实现 */
const _defaultFactory = new RpcSchemaFactory<CallContext, {}>(baseContext.wire, []);

export class RpcSchema {
  /**
   * 按 ctx 规格建一个**带 ctx 类型**的 schema 工厂（实例）。
   *
   * 之后用它（或 `.with(...)` 扩展出来的新工厂）产出的每个节点都带着 ctx 类型。
   */
  static of<TCtx extends object>(spec: ContextSpec<TCtx>): RpcSchemaFactory<TCtx, {}> {
    return new RpcSchemaFactory<TCtx, {}>(spec.wire, []);
  }

  static unary<const TSchema extends Record<string, z.ZodTypeAny>, TOutput>(
    config: _RpcSchemaUnaryConfig<TSchema, TOutput>,
  ): ProcedureMeta<{ [K in keyof TSchema]: z.output<TSchema[K]> }, TOutput, never, never, 'unary'> {
    return _defaultFactory.unary(config);
  }

  static serverStream<const TSchema extends Record<string, z.ZodTypeAny>, TOutput>(
    config: _RpcSchemaServerStreamConfig<TSchema, TOutput>,
  ): ProcedureMeta<
    { [K in keyof TSchema]: z.output<TSchema[K]> },
    TOutput,
    never,
    TOutput,
    'server'
  > {
    return _defaultFactory.serverStream(config);
  }

  static clientStream<const TSchema extends Record<string, z.ZodTypeAny>, TChunk, TOutput>(
    config: _RpcSchemaClientStreamConfig<TSchema, TChunk, TOutput>,
  ): ProcedureMeta<
    { [K in keyof TSchema]: z.output<TSchema[K]> },
    TOutput,
    TChunk,
    never,
    'client'
  > {
    return _defaultFactory.clientStream(config);
  }

  static bidiStream<const TSchema extends Record<string, z.ZodTypeAny>, TChunkIn, TChunkOut>(
    config: _RpcSchemaBidiStreamConfig<TSchema, TChunkIn, TChunkOut>,
  ): ProcedureMeta<
    { [K in keyof TSchema]: z.output<TSchema[K]> },
    TChunkOut,
    TChunkIn,
    TChunkOut,
    'bidi'
  > {
    return _defaultFactory.bidiStream(config);
  }

  /**
   * 静态 group：TCtx = CallContext（库缺省基础 ctx）。需要自定义 ctx 用 `RpcSchema.of(spec).group(...)`。
   */
  static group<const TChildren extends _Router>(
    config: _RpcSchemaGroupConfig & { children: TChildren },
  ): ProcedureMeta<unknown, unknown, never, never, 'group'> & TChildren {
    return _defaultFactory.group(config);
  }
}

// ═══════════════════════════════════════════════════
//  内部工厂底层
// ═══════════════════════════════════════════════════

function _makeMeta(
  config: {
    desc?: string;
    children?: _Router;
    alias?: string | readonly string[];
    deprecated?: string;
  },
  streamMode: string,
  inputSchema?: z.ZodTypeAny,
  outputSchema?: z.ZodTypeAny,
  chunkInSchema?: z.ZodTypeAny,
  chunkOutSchema?: z.ZodTypeAny,
): any {
  const desc = config.desc ? dedent(config.desc) : undefined;
  const meta: any = {
    _type: 'procedure',
    // 命令面（##518）：别名 / 弃用声明在**具体命令**上，而不是 CLI 的全局表
    ...(config.alias === undefined ? {} : { alias: config.alias }),
    ...(config.deprecated === undefined ? {} : { deprecated: config.deprecated }),
    _input: undefined,
    _output: undefined,
    _chunkIn: undefined,
    _chunkOut: undefined,
    _streamMode: streamMode,
    inputSchema,
    outputSchema,
    chunkInSchema,
    chunkOutSchema,
    desc,
    // 单行简介 = desc 首行（命令列表/父命令列表展示）
    title: (desc ?? '').split('\n')[0]?.trim() ?? '',
    children: config.children,
  };
  return meta;
}

/** 多行模板字符串剥公共缩进：去首行空行与尾随空白，内容行按公共前导空格裁剪。
 *  TS 模板字符串原样保留每行前导空格（源码缩进），为保持树形缩进写多行 desc 时会带出前导空格，
 *  故在 meta 创建时统一 dedent（规范写法：反引号独立成行 + 内容行统一缩进）。 */
function dedent(s: string): string {
  const lines = s.replace(/^\n/, '').split('\n');
  const indents = lines.filter((l) => l.trim()).map((l) => l.match(/^ */)?.[0].length ?? 0);
  const min = indents.length ? Math.min(...indents) : 0;
  return lines
    .map((l) => l.slice(min))
    .join('\n')
    .trimEnd();
}

// ═══════════════════════════════════════════════════
//  _Router 组合工具
// ═══════════════════════════════════════════════════

/** 递归把每个父命令（RpcSchema.group）的 children 摊平到自身（保留 app.task.create 访问路径），
 *  并保留 children 字段供 buildRouteTree 递归（叶/父判定靠 _streamMode==='group'）。 */
function _flattenChildren(node: _Router): void {
  for (const key of Object.keys(node)) {
    const val = node[key];
    if (val && typeof val === 'object' && !Array.isArray(val)) {
      const meta = val as _AnyProcedureMeta;
      if (meta.children && typeof meta.children === 'object') {
        for (const [ck, cv] of Object.entries(meta.children)) {
          (meta as any)[ck] = cv;
        }
        // 不删 children：buildRouteTree 靠 val.children 识别父命令
      }
      // 递归子命令（children 或摊平键里的 meta）
      _flattenChildren(meta as unknown as _Router);
    }
  }
}

/** 递归给整棵 router 树（含父命令 group）的每个 meta 回写方法全名（相对路径）到 name。
 *  父命令与叶子统一具备 name，供 ServerBinding onXxx(meta, handler) 与 CLI 命令树使用。 */
// ═══════════════════════════════════════════════════
//  Client 工厂（typed）与转发
// ═══════════════════════════════════════════════════

export { createTypedClient } from './typed-client.js';
export type { TypedClient } from './typed-client.js';

/**
 * 递归把路径写回 meta.name（`bindNames` 的实现）。
 *
 * 为什么要「相对路径」而不是模块全名：`binding.on` 的查找键是**这一棵树内**的路径，
 * 模块名由 `defineService` 在注册时拼（`${name}.${path}`）。两件事分开，同一棵树才能
 * 挂到不同模块名下。
 */
