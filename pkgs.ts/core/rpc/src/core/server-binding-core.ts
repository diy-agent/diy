/**
 * server-binding-core.ts — 各 ServerBinding 共享的注册核心（第2层）
 *
 * 纯注册逻辑，与具体协议无关：持有 4 张 method→handler 表、meta.name 解析、
 * unwrap 解包 + zod 校验。ChannelServerBinding / HttpServerBinding 继承它，
 * 各自只写协议 dispatch（envelope / http2 stream），不再重复注册机制。
 */

import type { StreamHandle } from './types.js';
import type { ClientBinding } from './server-binding.js';
import {
  _validateInput,
  type _AnyProcedureMeta,
  type _HandlerForProc,
  type _Router,
} from './meta.js';
import { _flattenRouter, _isProcedure } from './_tree.js';
import { mountService } from './scope.js';

type UnaryHandler = (params: unknown, signal: AbortSignal) => unknown;
type ServerStreamHandler = (params: unknown, signal: AbortSignal) => AsyncGenerator<unknown>;
type ClientStreamHandler = (
  params: unknown,
  chunks: StreamHandle<unknown>,
  signal: AbortSignal,
) => Promise<unknown>;
type BidiStreamHandler = (
  params: unknown,
  incoming: StreamHandle<unknown>,
  signal: AbortSignal,
) => AsyncGenerator<unknown>;
/** 各 onXxx 内部 handler 形态：收 { input, meta, stream?, signal }（与 _HandlerForProc 一致） */
type HandlerFn = (opts: {
  input: unknown;
  meta: unknown;
  stream?: unknown;
  signal: AbortSignal;
}) => unknown;

/** 从 envelope params 解包出 { input, meta, stream?, signal }，并对 input 做 zod 校验 */
function unwrap(
  meta: _AnyProcedureMeta,
  params: unknown,
  stream?: unknown,
  signal?: AbortSignal,
): { input: unknown; meta: unknown; stream?: unknown; signal: AbortSignal } {
  const { input, meta: m } = (params ?? {}) as { input?: unknown; meta?: unknown };
  // signal 缺省（裸调用/旧 dispatch 路径）时给永不安的哨兵 —— handler 永远可读
  // opts.signal，不会 undefined 崩；哨兵永不 abort 表示「无取消上下文可用」。
  const sig = signal ?? new AbortController().signal;
  return { input: _validateInput(meta, input), meta: m ?? {}, stream, signal: sig };
}

/**
 * 服务端绑定共享核心。注册（on(meta, handler)，按 _streamMode 分发）与 name 解析 / unwrap /
 * zod 校验在此一处实现；子类经受保护的 accessor 取 handler，把 method 映射到线协议。
 */
export abstract class ServerBindingCore {
  protected _unaries = new Map<string, UnaryHandler>();
  protected _serverStreams = new Map<string, ServerStreamHandler>();
  protected _clientStreams = new Map<string, ClientStreamHandler>();
  protected _bidiStreams = new Map<string, BidiStreamHandler>();

  /** 已注册的全部方法名（四个 streamMode 的并集）。见 `ServerBinding.listRegistered`。 */
  listRegistered(): string[] {
    return [
      ...this._unaries.keys(),
      ...this._serverStreams.keys(),
      ...this._clientStreams.keys(),
      ...this._bidiStreams.keys(),
    ];
  }

  /** 从 meta 取方法全名；未经 router() 回写（无 name）则明确报错 */
  protected _nameOf(meta: _AnyProcedureMeta): string {
    const name = meta.name;
    if (!name) {
      throw new Error('[ServerBinding] meta 无 name — 请用 router() 包裹 apiDef');
    }
    return name;
  }

  /** 注册前检查方法全名是否已存在——重复注册（多后端 scope 冲突的实质）显式报错 */
  private _assertNotRegistered(name: string): void {
    if (
      this._unaries.has(name) ||
      this._serverStreams.has(name) ||
      this._clientStreams.has(name) ||
      this._bidiStreams.has(name)
    ) {
      throw new Error(
        `[ServerBinding] 方法 "${name}" 已注册 — 每个方法只能归属一个后端（scope 冲突？）`,
      );
    }
  }

  /** 注册一个方法：按 meta._streamMode 存到对应表；重复注册（多后端 scope 冲突的实质）显式报错 */
  _on<M extends _AnyProcedureMeta>(path: string, meta: M, handler: _HandlerForProc<M>): void {
    const name = path;
    if (!name) throw new Error('[ServerBinding] on: path 不能为空');
    this._assertNotRegistered(name);
    const mode = meta._streamMode;
    if (mode === 'unary') {
      this._unaries.set(name, (params, signal) =>
        (handler as HandlerFn)(unwrap(meta, params, undefined, signal)),
      );
    } else if (mode === 'server') {
      this._serverStreams.set(
        name,
        (params, signal) =>
          (handler as HandlerFn)(
            unwrap(meta, params, undefined, signal),
          ) as AsyncGenerator<unknown>,
      );
    } else if (mode === 'client') {
      this._clientStreams.set(
        name,
        (params, chunks, signal) =>
          (handler as HandlerFn)(unwrap(meta, params, chunks, signal)) as Promise<unknown>,
      );
    } else if (mode === 'bidi') {
      this._bidiStreams.set(
        name,
        (params, incoming, signal) =>
          (handler as HandlerFn)(unwrap(meta, params, incoming, signal)) as AsyncGenerator<unknown>,
      );
    }
  }

  /** 挂载一个模块到指定前缀（前缀由宿主给，见 scope.ts） */
  use<T extends _Router | _AnyProcedureMeta>(options: {
    readonly prefix: string;
    readonly api: T;
    readonly handlers: unknown;
  }): void {
    mountService(this as never, options as never);
  }

  /** 清空所有注册表（子类 destroy 复用） */
  protected _clear(): void {
    this._unaries.clear();
    this._serverStreams.clear();
    this._clientStreams.clear();
    this._bidiStreams.clear();
  }

  // ═══════════════════════════════════════════════════
  //  注册辅助：转发
  // ═══════════════════════════════════════════════════

  /**
   * 注册转发：把 router 子树（裸 _Router 或 RpcSchema.group 子树）下的每个方法注册为转发
   * handler——收到调用后经 client 发到远端（如 ipcTransport → renderer），拿回结果/逐块回写。
   * `prefix` 是**远端注册时用的名字前缀**（如 `"diy.ui."`）。转发必须用与远端
   * **同一个全名**，否则 `client.invoke(full, ...)` 在远端找不到方法。
   *
   * ⚠️ 2026-11：以前这里读 `meta.name`（要靠 `RpcSchema.bindNames` 回写），
   * 现在 `on` 是显式路径、`bindNames` 已退役 —— 改成**显式传 prefix**。
   * 漏传 prefix 的症状：main 注册成 `component.list`，renderer 是 `diy.ui.component.list`，
   * 跨进程调用一律 `Unknown method`。
   */
  onForward(router: _Router | _AnyProcedureMeta, client: ClientBinding, prefix: string): void {
    const subtree =
      _isProcedure(router) && router._streamMode === 'group'
        ? (router.children as _Router)
        : (router as _Router);
    for (const [name, def] of Object.entries(_flattenRouter(subtree))) {
      const full = prefix + name;
      const mode = def._streamMode;

      if (mode === 'unary') {
        this._on(
          full,
          def as _AnyProcedureMeta,
          ((opts: { input: unknown; meta: unknown; signal: AbortSignal }) =>
            client.invoke(
              full,
              { input: opts.input, meta: opts.meta },
              { signal: opts.signal },
            )) as any,
        );
      } else if (mode === 'server') {
        this._on(
          full,
          def as _AnyProcedureMeta,
          ((opts: { input: unknown; meta: unknown; signal: AbortSignal }) =>
            this._forwardServerStream(client, full, opts)) as any,
        );
      } else if (mode === 'client') {
        // 来源 incoming 流原样桥接给远端（StreamHandle 即 AsyncIterable）
        this._on(
          full,
          def as _AnyProcedureMeta,
          ((opts: { input: unknown; meta: unknown; stream?: unknown; signal: AbortSignal }) =>
            client.clientStream(
              full,
              { input: opts.input, meta: opts.meta },
              opts.stream as AsyncIterable<unknown>,
              { signal: opts.signal },
            )) as any,
        );
      } else if (mode === 'bidi') {
        this._on(
          full,
          def as _AnyProcedureMeta,
          ((opts: { input: unknown; meta: unknown; stream?: unknown; signal: AbortSignal }) =>
            this._forwardBidiStream(client, full, opts)) as any,
        );
      } else {
        throw new Error(`[ServerBinding] ${full}: 未知 stream mode ${mode}`);
      }
    }
  }

  private async *_forwardServerStream(
    client: ClientBinding,
    full: string,
    opts: { input: unknown; meta: unknown; signal?: AbortSignal },
  ): AsyncGenerator<unknown> {
    const handle = await client.serverStream(
      full,
      { input: opts.input, meta: opts.meta },
      { signal: opts.signal },
    );
    for await (const chunk of handle) yield chunk;
  }

  private async *_forwardBidiStream(
    client: ClientBinding,
    full: string,
    opts: { input: unknown; meta: unknown; stream?: unknown; signal?: AbortSignal },
  ): AsyncGenerator<unknown> {
    const handle = await client.bidiStream(
      full,
      { input: opts.input, meta: opts.meta },
      opts.stream as AsyncIterable<unknown>,
      { signal: opts.signal },
    );
    for await (const chunk of handle) yield chunk;
  }

  // ── dispatch accessors：子类把 method 映射到线协议时按需取 handler ──

  /** 由 method 推断已注册的流模式（用于 stream 路由） */
  protected _modeOf(method: string): 'unary' | 'server' | 'client' | 'bidi' | null {
    if (this._serverStreams.has(method)) return 'server';
    if (this._clientStreams.has(method)) return 'client';
    if (this._bidiStreams.has(method)) return 'bidi';
    if (this._unaries.has(method)) return 'unary';
    return null;
  }

  protected _getUnary(method: string): UnaryHandler | undefined {
    return this._unaries.get(method);
  }
  protected _getServer(method: string): ServerStreamHandler | undefined {
    return this._serverStreams.get(method);
  }
  protected _getClient(method: string): ClientStreamHandler | undefined {
    return this._clientStreams.get(method);
  }
  protected _getBidi(method: string): BidiStreamHandler | undefined {
    return this._bidiStreams.get(method);
  }
}
