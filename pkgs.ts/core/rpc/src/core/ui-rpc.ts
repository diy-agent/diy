// ui-rpc.ts —— 模块自报的 **UI RPC** 契约：`<namespace>.ui.<method>`
//
// 为什么要有这条约定：bot 要「读界面实际展示什么」（自诊断 UI 问题）时不能去抓 DOM ——
// 应当调 UI 自己的 RPC（语义快照，不是 HTML / 像素）。
//
// 命名空间**不设公共 `ui.*` 域**，而是挂在**模块自己的命名空间**下：`compact.ui.*` /
// `work.ui.*` …… 谁的面板谁负责，不挤在一块、也不跟别人的域撞名。
//
// 依赖倒置：宿主（diy2 server / run_code / apiHelp）**不列任何具体模块的 UI RPC** ——
// 模块导出 `defineUiRpc({ namespace, ui, handlers })`（schema + 端口 handler），组合根只做
// 通用装配：
//   · `withUiRpcs(api, pieces)` —— 并进契约树（给 typed client 与 apiHelp 同一份）
//   · `uiRpcMountOf(piece)`     —— 给 ServerBinding 挂载的 `{ api, handlers }`
// 模块提供契约与逻辑，数据由组合根通过端口（port）注入 —— 模块不认识 store / actor。

import type { _AnyProcedureMeta, _Router } from './meta.js';
import { RpcSchema } from './rpc.js';
import type { HandlersOf } from './service.js';

/** 命名空间只收小写字母数字（与 `vars` 的 key 规范一致；别写点 / 大写 / 下划线） */
const NAMESPACE_RE = /^[a-z][a-z0-9]*$/;

/** 一块 UI RPC 贡献的运行时形状（组合根只按 `namespace` 挂，不看具体方法） */
export interface UiRpcPiece {
    /** 一级命名空间（模块自己的域，如 `compact`）：方法最终挂成 `<namespace>.ui.<method>` */
    readonly namespace: string;
    /** `ui` 子组（RpcSchema.group，children = 方法） */
    readonly ui: _AnyProcedureMeta | _Router;
    /** 与 ui 同构的 handlers */
    readonly handlers: unknown;
}

/** 声明一个 UI RPC 贡献（命名空间格式在这里校验 —— 拼错启动就炸，不留到调用时） */
export function defineUiRpc<Ui extends _AnyProcedureMeta | _Router>(piece: {
    readonly namespace: string;
    readonly ui: Ui;
    readonly handlers: HandlersOf<Ui>;
}): UiRpcPiece {
    if (!NAMESPACE_RE.test(piece.namespace)) {
        throw new Error(
            `defineUiRpc: namespace 必须匹配 ${String(NAMESPACE_RE)}（收到 ${JSON.stringify(piece.namespace)}）`,
        );
    }
    return piece;
}

/**
 * 把一批 UI RPC 贡献并进一棵契约树（给 typed client / apiHelp 用）。
 *
 * 同名命名空间**合并**：`compact` 原有的 `get` / `save` 保留，新增 `compact.ui.*`。
 * 只读不写回原树（返回新 group），同一棵 base 可以配不同贡献。
 */
export function withUiRpcs(base: _AnyProcedureMeta | _Router, pieces: readonly UiRpcPiece[]): _Router {
    if (pieces.length === 0) return base as unknown as _Router;
    const baseChildren = ((base as unknown as { children?: Record<string, unknown> }).children ?? {}) as Record<
        string,
        unknown
    >;
    const children: Record<string, unknown> = { ...baseChildren };
    for (const piece of pieces) {
        const existing = children[piece.namespace];
        let existingChildren: Record<string, unknown> = {};
        if (existing !== null && typeof existing === 'object') {
            const node = existing as { children?: Record<string, unknown> };
            existingChildren =
                node.children === undefined ? { ...(existing as Record<string, unknown>) } : { ...node.children };
        }
        children[piece.namespace] = RpcSchema.group({
            children: { ...existingChildren, ui: piece.ui } as _Router,
        });
    }
    return RpcSchema.group({ children: children as _Router });
}

/**
 * 一块 UI RPC 贡献 → 单独挂载用的 `{ api, handlers }`（`server.use({ prefix: 'diy2', ... })`）。
 *
 * 独立挂（而不是塞进 diy2Api 的大 handlers）是依赖倒置的落点：宿主不认识模块的 ui 方法，
 * 遍历 `pieces` 循环 `server.use` 即可；路径与 diy2Api 里已有方法不冲突（`<ns>.ui.*`）。
 */
export function uiRpcMountOf(piece: UiRpcPiece): {
    api: _Router;
    handlers: Record<string, unknown>;
} {
    return {
        api: RpcSchema.group({
            children: {
                [piece.namespace]: RpcSchema.group({
                    children: { ui: piece.ui } as _Router,
                }),
            } as _Router,
        }),
        handlers: { [piece.namespace]: { ui: piece.handlers } },
    };
}
