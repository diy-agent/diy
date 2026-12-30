/**
 * server-binding.ts — 第2层端口：ClientBinding / ServerBinding 接口
 *
 * 与 meta.ts（第2层类型）同层。端口描述 4 种调用语义
 * （unary / serverStream / clientStream / bidiStream）：
 *   - ServerBinding.on(meta, handler)：注册一个方法，handler 类型从 meta 的
 *     _streamMode 推导（收 { input, meta, stream? }），meta 自带 mode 无需分开
 *   - ClientBinding.invoke/serverStream/...：客户端按调用语义显式选择
 * 具体绑定（ChannelServerBinding / HttpServerBinding）各自把语义映射到协议常态。
 */

import type { StreamHandle } from './types.js';
import type { _ErrorPayload, _ErrorProtocolExt } from './error.js';
import type { _AnyProcedureMeta, _HandlerForProc, _Router } from './meta.js';
import type { HandlersOf, UseContextOption } from './service.js';

// ═══════════════════════════════════════════════════
//  CallOptions — 通用调用选项（取消/超时）
// ═══════════════════════════════════════════════════

export interface CallOptions {
  /**
   * 这次调用随信封带的 **wire 上下文**（header 字段：requestId / botId / chatId / jwt…）。
   * typed client 的 `context` 处理器产出它，一般不用手写。
   */
  header?: Record<string, unknown>;
  /**
   * 取消信号。abort → 调用立即以 `CANCELLED` 落定（流式调用同时向服务端发 cancel
   * 帧并 error 本地队列）；共享 signal 的 listener 随调用落定自动移除。
   */
  signal?: AbortSignal;
  /**
   * **init/ack 窗口超时**（毫秒，非全调用 deadline）：仅约束「发出调用 → 收到 ack/
   * 首个响应」，结果/流阶段的等待不设隐式超时（流式场景只约束 init，与 bidi 一致）。
   * 需要整段 deadline 时用 `AbortSignal.timeout()`/`AbortSignal.any()` 配合 `signal`。
   */
  timeout?: number;
}

// ═══════════════════════════════════════════════════
//  ServerBinding — 服务端端口（以 meta 为键强类型注册）
// ═══════════════════════════════════════════════════

export interface ServerBinding {
  /** 注册一个方法；handler 签名随 meta._streamMode 推导 */
  /**
   * **内部注册原语** —— 业务代码不要用。
   *
   * 唯一的生产调用方是 `defineService.bind`（它按 `name + 树内 path` 拼路径）。
   * 外部想挂 handler，请用 `xxxService.bind(server, handlers)` —— 那样有
   * **整棵树的静态约束**（少一个方法 / 签名不对都是编译错误）；
   * 这里只有单个 meta 的约束，且路径是手写字符串（拼错 tsc 看不见）。
   *
   * 改名成 `_on` 就是让它在 IDE 补全里靠后、在 code review 里醒目。
   *
   * 注册一个方法 —— **显式路径**形式。
   *
   * 与下面的两参重载的区别：**不读 `meta.name`**，所以调用方不必先
   * `RpcSchema.bindNames(整棵树)`。路径就在这一行，grep 得到。
   *
   * ```ts
   * binding.on("diy.task.create", api.task.create, handler);
   * ```
   *
   * 为什么还要传 meta：handler 的参数类型从它推（`{ input, signal }` 的形状），
   * 运行时还要用它做 zod 校验（`inputSchema`）。
   */
  _on<M extends _AnyProcedureMeta>(path: string, meta: M, handler: _HandlerForProc<M>): void;
  /**
   * **挂载一个模块**：前缀由调用方（宿主）给，模块自己不知道名字。
   *
   * ```ts
   * server.use({ prefix: 'diy.task', api: taskApi, handlers: { list, create } });
   * ```
   *
   * 与 `defineService.bind` 的差别只有一处：前缀是参数 ⇒ 同一个 api 能挂到
   * 不同前缀（多租户 / 兼容别名），换部署位置不用改模块源码。
   * `handlers` 与 api 同构（`HandlersOf<typeof api>`）：少一个方法就是编译错误。
   */
  use<T extends _Router | _AnyProcedureMeta>(
    options: {
      readonly prefix: string;
      readonly api: T;
      readonly handlers: HandlersOf<T>;
    } & UseContextOption<T>,
  ): void;
  /**
   * 列出**已注册**的全部方法名。
   *
   * 用途：装配完成后做一次「登记 vs 实现」的对账 —— apiDef 里声明的每个方法都必须
   * 有人 bind，否则运行期才回 `Unknown method`（比启动就炸难查一个数量级）。
   * 见 `assertFullyBound()`。
   */
  listRegistered(): string[];

  destroy(): void;
}

// ═══════════════════════════════════════════════════
//  ClientBinding — 客户端端口（只描述调用语义）
// ═══════════════════════════════════════════════════

export interface ClientBinding {
  invoke<TReq = unknown, TRes = unknown>(
    method: string,
    params?: TReq,
    options?: CallOptions,
  ): Promise<TRes>;

  serverStream<TReq = unknown, TYield = unknown>(
    method: string,
    params?: TReq,
    options?: CallOptions,
  ): Promise<StreamHandle<TYield>>;

  clientStream<TReq = unknown, TChunk = unknown, TRes = unknown>(
    method: string,
    params: TReq,
    chunks: AsyncIterable<TChunk>,
    options?: CallOptions,
  ): Promise<TRes>;

  bidiStream<TReq = unknown, TChIn = unknown, TChOut = unknown>(
    method: string,
    params: TReq,
    chunks: AsyncIterable<TChIn>,
    options?: CallOptions,
  ): Promise<StreamHandle<TChOut>>;

  dispose(): void;
}

// re-export 供第3层/绑定用，避免重复 import 路径
/** @internal */
export type { _ErrorPayload, _ErrorProtocolExt };
