/**
 * core/index.ts — @diy-agent/rpc 平台无关浏览器安全核 barrel
 *
 * 这是 @diy-agent/rpc 根导出的统一公共代码。只含纯 TS + zod，无 node/electron/http/ws 依赖，
 * tsconfig.browser 只 include 本目录（+ src/index.ts 根 barrel）。具体线协议绑定
 * （transport/http|ws|electron）与 CLI（cli/）另立目录，经子路径导出。
 */

// Zod 扩展：cliArg / cliOption（side-effect import，必须在任何 schema 定义前执行）
//
// 「schema 定义前」是**字面**要求，不是顺序洁癖：zod v4 的 schema 实例在创建时就把原型链定死，
// 事后往 `z.ZodType.prototype` 上补方法看不见（实测：先建 `z.enum(...)` 再打补丁 → 该实例上
// 没有 `cliArg`）。而**打包会把被多个 chunk 共用的模块提升成独立 chunk，先于入口模块体求值** ——
// 于是一个带 schema 的模块只要被拖进共享 chunk，它的 schema 就"先于补丁"创建了，症状是启动即
// `TypeError: TaskStateSchema.cliArg is not a function`（实测于 ##322：把共享常量模块
// shared/task-head.ts 牵进了 shared/task-detail.ts → main/core/task-state.ts）。
import './_cli-meta.js';

// 传输类型（消费者可见的最小面：信封内部类型 _Envelope/_CallMsg/_DataMsg/_EndMsg/_StreamMode 不外泄）
export type { EnvelopeTransport, StreamHandle } from './types.js';
// 错误（跨线抛出的公共错误类型；序列化内部件 _toErrorPayload/_fromErrorPayload 不外泄）
export { RpcError, toRpcError } from './error.js';
// 端口接口
export type { ServerBinding, ClientBinding, CallOptions } from './server-binding.js';
// meta 类型：RpcSchema 工厂的返回类型，消费方导出定义时被推断类型引用，必须可命名
export type { ProcedureMeta } from './meta.js';
// _Router 是 ProcedureMeta.children 的类型（RpcSchema 返回类型被消费方导出值引用），
// 不导出则消费方 `export const apiDef = router({...})` 触发 TS2883（与 ProcedureMeta 同理）。
export type { _Router } from './meta.js';
// 具体绑定 + 内存通道
export { ChannelServerBinding } from './channel-server-binding.js';
export { ChannelClientBinding } from './channel-client-binding.js';
export { createMemTransportPair } from './mem.js';
// 第3层语义 API
export { RpcSchema, RpcSchemaFactory, createTypedClient } from './rpc.js';
export type { TypedClient } from './rpc.js';
// 调用上下文（ctx）：wire / 派生字段定义与 provider 类型
export {
  baseContext,
  ctxField,
  defineContext,
  derivedField,
} from './context.js';
export type {
  CallContext,
  ContextSpec,
  CtxField,
  CtxProvider,
  CtxProviderArgs,
  DerivedField,
  WireFieldSpec,
} from './context.js';

// 模块化的 API 单元（defineService / HandlersOf）
export * from './service.js';
// 模块自报的 UI RPC（`<namespace>.ui.*`）通用装配：依赖倒置的挂载点
export * from './ui-rpc.js';

// 挂载点（prefix）与模块（api）分离：同一个 api 能挂到多个前缀，换部署位置不改模块源码
export { mountService, createScopedClient } from './scope.js';
// 把 api 树拍平成「方法名 → meta」（CLI 生成器与 apiHelp 清单共用；带下划线 = 内部契约，
// 只给基础设施层用，业务代码不要拿它绕开 typed client）
export { _flattenRouter } from './_tree.js';
// `_AnyProcedureMeta` 是 `_flattenRouter` 的值类型：不导出则使用方只能拿到 unknown
export type { _AnyProcedureMeta } from './meta.js';
// zod → 「一行签名 / 字段表 / 返回摘要」：apiHelp 清单与 CLI help 共用同一套反射
// （##53：清单原先只有 path+desc+mode，模型不知道要传什么参数）
export { fieldsOf, returnSummaryOf, signatureOf, typeNameOf, type FieldSummary } from './_schema-summary.js';
export type { ScopedClient } from './scope.js';
