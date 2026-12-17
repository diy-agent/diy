// mount-tools.test.ts —— bot 的可挂载资源工具（u17）：mount / unmount / mount_list。
//
// 判据：
//   T1 mount_list 给可挂项（id / namespace / key / desc / mounted）+ namespaces，不靠猜；
//      可按 namespace / mountedOnly 过滤
//   T2 mount 成功后挂载集变化；未知 id 失败并给候选（不静默）
//   T3 unmount 从挂载集摘掉（随后 vars.mounts 落 null 由 context 层保证）
import { describe, expect, it } from 'vitest';

import { createMountLayer } from '@diy-agent/context';

import { buildChatTools } from '../../chat-tools/src/index';
import { mountTools } from '../../chat-tools/src/mounts';

type Exec<I> = (input: I, opts: never) => Promise<Record<string, unknown>>;

function setup() {
    const layer = createMountLayer();
    layer.register('skill', {
        desc: '技能',
        entries: () => [
            { key: 'demo', desc: '演示技能', read: () => '正文' },
            { key: 'other', desc: '另一份', read: () => '另一份正文' },
        ],
    });
    return { layer, tools: mountTools(layer) };
}

describe('T1 mount_list：可挂什么（不靠猜）', () => {
    it('列 items + namespaces，带 mounted 标记；可按 mountedOnly 过滤', async () => {
        const { layer, tools } = setup();
        const list = tools.mount_list.execute as unknown as Exec<{
            namespace?: string;
            mountedOnly?: boolean;
        }>;
        const all = await list({}, {} as never);
        expect(all['namespaces']).toEqual(['skill']);
        expect(all['items']).toEqual([
            { id: 'skill:demo', namespace: 'skill', key: 'demo', desc: '演示技能', mounted: false },
            { id: 'skill:other', namespace: 'skill', key: 'other', desc: '另一份', mounted: false },
        ]);
        expect(all['mounted']).toEqual([]);

        layer.mount('skill:demo');
        const only = await list({ mountedOnly: true }, {} as never);
        expect(only['items']).toEqual([
            { id: 'skill:demo', namespace: 'skill', key: 'demo', desc: '演示技能', mounted: true },
        ]);
        expect(only['mounted']).toEqual(['skill:demo']);
    });
});

describe('T1b buildChatTools 接线', () => {
    it('传了 mounts ⇒ 工具集里有 mount / unmount / mount_list', async () => {
        const { layer } = setup();
        const tools = buildChatTools({ cwd: process.cwd(), shell: false, mounts: layer });
        expect(Object.keys(tools)).toEqual(expect.arrayContaining(['mount', 'unmount', 'mount_list']));
        const list = tools['mount_list'] as unknown as Exec<Record<string, never>>;
        const out = await list.execute({}, {} as never);
        expect(out['namespaces']).toEqual(['skill']);
        // 不传 mounts ⇒ 没这三个工具
        expect(buildChatTools({ cwd: process.cwd(), shell: false })['mount_list']).toBeUndefined();
    });
});

describe('T2/T3 mount / unmount', () => {
    it('mount 成功 → 挂载集有它；重复挂幂等；unmount 摘掉', async () => {
        const { layer, tools } = setup();
        const mount = tools.mount.execute as unknown as Exec<{ id: string }>;
        const unmount = tools.unmount.execute as unknown as Exec<{ id: string }>;

        expect(await mount({ id: 'skill:demo' }, {} as never)).toEqual({
            ok: true,
            id: 'skill:demo',
            mounted: ['skill:demo'],
        });
        expect(layer.values()).toEqual({ 'skill:demo': '正文' });
        expect(await mount({ id: 'skill:demo' }, {} as never)).toEqual({
            ok: true,
            id: 'skill:demo',
            mounted: ['skill:demo'],
        });

        expect(await unmount({ id: 'skill:demo' }, {} as never)).toEqual({
            ok: true,
            id: 'skill:demo',
            mounted: [],
        });
        expect(layer.values()).toBeUndefined();
    });

    it('未知 / 非法 id：ok=false + 原因，不静默；mount 还带候选清单', async () => {
        const { tools } = setup();
        const mount = tools.mount.execute as unknown as Exec<{ id: string }>;
        const out = await mount({ id: 'skill:missing' }, {} as never);
        expect(out['ok']).toBe(false);
        expect(out['error']).toContain('skill:missing');
        expect(out['candidates']).toEqual(['skill:demo', 'skill:other']);

        const unmount = tools.unmount.execute as unknown as Exec<{ id: string }>;
        const bad = await unmount({ id: 'bad' }, {} as never);
        expect(bad['ok']).toBe(false);
        expect(String(bad['error'])).toContain('不合法');
    });
});
