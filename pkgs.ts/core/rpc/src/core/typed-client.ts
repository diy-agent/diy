/**
 * typed-client.ts — 从 meta 的 zod schema 推导强类型 client
 *
 * 类型完全来自 meta 的 zod schema（z.infer），且每次调用做 runtime zod input 校验。
 *
 * 依赖：ClientBinding / _flattenRouter（第2层），RpcSchema 定义的 meta（无 call）。
 */

import { z } from 'zod';
import type { CallOptions } from './channel-client-binding.js';
import type { StreamHandle } from './types.js';
import type { ClientBinding } from './server-binding.js';
import type { WireCtxOf } from './service.js';
import { _flattenRouter } from './_tree.js';

// ═══════════════════════════════════════════════════
//  类型工具 — 从 meta 的 zod schema 推导
// ═══════════════════════════════════════════════════

// 注意 schema 字段是可选的，用 `?:` + infer 匹配
type ProcInput<T> = T extends { inputSchema?: z.ZodType<infer I> } ? I : never;
type ProcOutput<T> = T extends { outputSchema?: z.ZodType<infer O> } ? O : never;
type ProcChunkIn<T> = T extends { chunkInSchema?: z.ZodType<infer C> } ? C : never;
type ProcChunkOut<T> = T extends { chunkOutSchema?: z.ZodType<infer C> } ? C : never;

/**
 * 从 meta router 树推导强类型 client。
 *
 *  unary   → (input, options?) => Promise<output>
 *  server  → (input, options?) => Promise<StreamHandle<output>>
 *  client  → (input, chunks, options?) => Promise<output>
 *  bidi    → (input, chunks, options?) => Promise<StreamHandle<chunkOut>>
 */
export type TypedClient<T> = {
  [K in keyof T]: T[K] extends { _type: 'procedure'; _streamMode: 'unary' }
    ? (input: ProcInput<T[K]>, options?: CallOptions) => Promise<ProcOutput<T[K]>>
    : T[K] extends { _type: 'procedure'; _streamMode: 'server' }
      ? (input: ProcInput<T[K]>, options?: CallOptions) => Promise<StreamHandle<ProcOutput<T[K]>>>
      : T[K] extends { _type: 'procedure'; _streamMode: 'client' }
        ? (
            input: ProcInput<T[K]>,
            chunks: ProcChunks<T[K]>,
            options?: CallOptions,
          ) => Promise<ProcOutput<T[K]>>
        : T[K] extends { _type: 'procedure'; _streamMode: 'bidi' }
          ? (
              input: ProcInput<T[K]>,
              chunks: ProcChunks<T[K]>,
              options?: CallOptions,
            ) => Promise<StreamHandle<ProcChunkOut<T[K]>>>
          : T[K] extends { _type: 'procedure'; _streamMode: 'group' }
            ? TypedClient<T[K]>
            : T[K] extends Record<string, unknown>
              ? TypedClient<T[K]>
              : never;
};

/** client/bidi stream 的 chunks 参数：AsyncIterable 或返回 AsyncIterable 的函数 */
type ProcChunks<T> = AsyncIterable<ProcChunkIn<T>> | (() => AsyncIterable<ProcChunkIn<T>>);

// ═══════════════════════════════════════════════════
//  运行时工厂
// ═══════════════════════════════════════════════════

function resolveChunks<T>(chunks: AsyncIterable<T> | (() => AsyncIterable<T>)): AsyncIterable<T> {
  return typeof chunks === 'function' ? chunks() : chunks;
}

/**
 * 从 meta（纯 zod 定义，无 call）创建强类型 client。
 *
 * 每次调用先做 zod input 校验，再发到 transport。
 */
export function createTypedClient<const T>(
  client: ClientBinding,
  meta: T,
  /**
   * `prefix` —— 把整棵 api 挂到某个**命名空间**下（模块化，2026-11-05）。
   *
   * 为什么需要：之前所有 procedure 共用一棵全局扁平命名空间（`page.list` / `task.get`），
   * 两个模块都有 `list` 就冲突。有了 `defineService('diy.ui.workbench', api)`，
   * 服务端注册成 `diy.ui.workbench.page.list`、客户端这里也按同一前缀取 —— 两端同一个值。
   *
   * 传空 / 不传 = 老行为（不加前缀），向后兼容。
   */
  options?: {
    readonly prefix?: string;
    /**
     * 客户端 **wire 上下文**处理器：返回 header 字段（requestId / botId / chatId / jwt…）。
     * 每次调用前求值，结果作为信封的 `header` 带给服务端（服务端据它造 ctx 初值）。
     */
    readonly context?: () => WireCtxOf<T> | Promise<WireCtxOf<T>>;
  },
): TypedClient<T> {
  const binding = client;
  const prefix = options?.prefix ?? '';
  const context = options?.context;
  /** 有 context 处理器时：先求值它（可以 async），把 header 裹进 CallOptions 再发调用 */
  const send = <R>(call: (o?: CallOptions) => R, callOpts?: CallOptions): R | Promise<R> => {
    if (!context) return call(callOpts);
    return Promise.resolve()
      .then(() => context())
      .then((header) =>
        call({
          ...callOpts,
          header: { ...callOpts?.header, ...(header as Record<string, unknown>) },
        }),
      );
  };
  const flat = _flattenRouter(meta as Parameters<typeof _flattenRouter>[0]);
  const modes: Record<string, string> = {};
  const schemas: Record<string, { input?: z.ZodType }> = {};
  for (const [rawName, def] of Object.entries(flat)) {
    const name = prefix === '' ? rawName : `${prefix}.${rawName}`;
    modes[name] = def._streamMode || 'unary';
    schemas[name] = { input: def.inputSchema };
  }

  const validate = (name: string, input: any) => {
    const sc = schemas[name];
    return sc.input ? sc.input.parse(input) : input;
  };

  const buildProxy = (base: string): any =>
    new Proxy({} as any, {
      get(_, method: string | symbol) {
        // Symbol 键不是方法名：`Object.assign` 拷贝、`inspect` / `Symbol.toStringTag`、
        // thenable 探测都会读它们。不拦的话 `${base}.${String(method)}` 直接抛
        // `Cannot convert a Symbol value to a string`（##87 实测：包一层部署信息就炸）。
        if (typeof method !== 'string') return undefined;
        const name = base ? `${base}.${method}` : method;
        const m = modes[name];
        if (!m) return buildProxy(name);

        if (m === 'server') {
          return (input: any, options?: CallOptions) => {
            const params = { input: validate(name, input), meta: {} };
            return send((o) => binding.serverStream(name, params, o), options);
          };
        }
        if (m === 'client') {
          return (input: any, chunks: any, options?: CallOptions) => {
            const params = { input: validate(name, input), meta: {} };
            const resolved = resolveChunks(chunks);
            return send((o) => binding.clientStream(name, params, resolved, o), options);
          };
        }
        if (m === 'bidi') {
          return (input: any, chunks: any, options?: CallOptions) => {
            const params = { input: validate(name, input), meta: {} };
            const resolved = resolveChunks(chunks);
            return send((o) => binding.bidiStream(name, params, resolved, o), options);
          };
        }
        return (input: any, options?: CallOptions) => {
          const params = { input: validate(name, input), meta: {} };
          return send((o) => binding.invoke(name, params, o), options);
        };
      },
    });

  return buildProxy(prefix) as TypedClient<T>;
}
