// ui-rpc.test.ts —— `<namespace>.ui.*` 的挂载约定（依赖倒置的通用装配）。
//
// 钉住两件事：① namespace 格式校验；② withUiRpcs 合并不覆盖同命名空间的已有方法、
// uiRpcMountOf 摊出的路径就是 `<ns>.ui.<method>`（diy2 服务端与 run_code / apiHelp 共用）。

import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { RpcSchema } from '../src/core/rpc';
import { _flattenRouter } from '../src/core/_tree';
import { defineUiRpc, uiRpcMountOf, withUiRpcs, type UiRpcPiece } from '../src/core/ui-rpc';

const pingUi = RpcSchema.group({
    children: {
        ping: RpcSchema.unary({ desc: 'ping', input: {}, output: z.unknown() }),
    },
});

const baseApi = RpcSchema.group({
    children: {
        compact: RpcSchema.group({
            children: {
                get: RpcSchema.unary({ input: {}, output: z.unknown() }),
            },
        }),
    },
});

function pieceOf(namespace: string): UiRpcPiece {
    return defineUiRpc({
        namespace,
        ui: pingUi,
        handlers: { ping: () => ({ ok: true }) },
    });
}

describe('defineUiRpc（命名空间格式）', () => {
    it('接受小写字母数字的 namespace', () => {
        expect(pieceOf('compact').namespace).toBe('compact');
        expect(pieceOf('work2').namespace).toBe('work2');
    });

    it('拒绝含点 / 大写 / 下划线 / 空串的 namespace', () => {
        expect(() => pieceOf('compact.ui')).toThrow('namespace');
        expect(() => pieceOf('Compact')).toThrow('namespace');
        expect(() => pieceOf('my_panel')).toThrow('namespace');
        expect(() => pieceOf('')).toThrow('namespace');
    });
});

describe('withUiRpcs / uiRpcMountOf（通用装配）', () => {
    it('并进契约树：新增 <ns>.ui.<method>，同命名空间原有方法保留', () => {
        const merged = withUiRpcs(baseApi, [pieceOf('compact'), pieceOf('work')]);
        const paths = Object.keys(_flattenRouter(merged)).sort();
        expect(paths).toEqual(['compact.get', 'compact.ui.ping', 'work.ui.ping']);
    });

    it('mount 出来的 api 路径就是 <ns>.ui.<method>，handlers 同构', () => {
        const piece = pieceOf('compact');
        const mount = uiRpcMountOf(piece);
        expect(Object.keys(_flattenRouter(mount.api))).toEqual(['compact.ui.ping']);
        expect(mount.handlers).toEqual({ compact: { ui: piece.handlers } });
    });
});
