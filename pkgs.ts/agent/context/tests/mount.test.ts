// mount.test.ts —— 可挂载上下文资源层（u15）。
//
// 判据：
//   M1 注册 namespace + 列可挂清单 + mount / unmount 改变挂载集并回调持久化钩子
//   M2 失败有原因（非法 id / 未注册 namespace / 清单里没有）；mount / unmount 幂等
//   M3 initial 恢复：未注册 namespace 的 id 先留着，注册后能投值；坏 id 丢掉
//   M4 `read()` 给 undefined/null 的项不投；值现算（资源改值不用重挂）
//   M5 动态单元进 vars：挂载 ⇒ 增量只发那一条；卸载 ⇒ 单元消失落 null；改值 ⇒ 再发新值
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import {
    DEFAULT_PRESENTATION_STRATEGY,
    childPathOf,
    createContextSession,
    createMountLayer,
    MOUNTS_KEY,
    mountIdOf,
    parseMountId,
    truncateMountText,
} from '../src/index.js';

describe('M1 挂载层：注册 / 清单 / mount / unmount / onChange', () => {
    it('可挂清单带 mounted 标记；mount / unmount 回调有序快照', () => {
        const changes: string[][] = [];
        const layer = createMountLayer({ onChange: (ids) => changes.push([...ids]) });
        layer.register('skill', {
            desc: '技能',
            entries: () => [
                { key: 'demo', desc: '演示技能', read: () => '技能正文' },
                { key: 'other', read: () => '另一份' },
            ],
        });
        expect(layer.list()).toEqual([
            { id: 'skill:demo', namespace: 'skill', key: 'demo', desc: '演示技能', mounted: false },
            { id: 'skill:other', namespace: 'skill', key: 'other', mounted: false },
        ]);

        expect(layer.mount('skill:demo')).toEqual({ ok: true });
        expect(layer.list()[0]?.mounted).toBe(true);
        expect(layer.values()).toEqual({ 'skill:demo': '技能正文' });
        expect(changes).toEqual([['skill:demo']]);

        // 幂等：再挂一次不改集合、不再回调
        expect(layer.mount('skill:demo')).toEqual({ ok: true });
        expect(changes).toHaveLength(1);

        expect(layer.unmount('skill:demo')).toEqual({ ok: true });
        expect(layer.values()).toBeUndefined();
        expect(changes).toEqual([['skill:demo'], []]);

        layer.mount('skill:other');
        layer.mount('skill:demo');
        expect(layer.snapshot()).toEqual(['skill:demo', 'skill:other']);
    });

    it('同名 namespace 再注册返回的回滚函数能把旧的接回来', () => {
        const layer = createMountLayer();
        layer.register('skill', { entries: () => [{ key: 'a', read: () => '旧' }] });
        const undo = layer.register('skill', { entries: () => [{ key: 'a', read: () => '新' }] });
        layer.mount('skill:a');
        expect(layer.values()).toEqual({ 'skill:a': '新' });
        undo();
        expect(layer.values()).toEqual({ 'skill:a': '旧' });
    });
});

describe('M2 失败原因与 id 解析', () => {
    it('非法 id / 未注册 namespace / 清单里没有 → ok=false + 原因', () => {
        const layer = createMountLayer();
        expect(layer.mount('bad').ok).toBe(false);
        expect(layer.mount('nosuch:x')).toEqual({ ok: false, reason: '没有注册命名空间「nosuch」' });
        expect(layer.mount('Skill:x').ok).toBe(false); // namespace 必须小写开头
        layer.register('skill', { entries: () => [{ key: 'a', read: () => 1 }] });
        expect(layer.mount('skill:missing')).toEqual({ ok: false, reason: '可挂清单里没有「skill:missing」' });
        expect(layer.unmount('bad').ok).toBe(false);
    });

    it('mountIdOf / parseMountId 互逆；空 / 缺冒号 / 空段 = null', () => {
        expect(mountIdOf('skill', 'diy-dev')).toBe('skill:diy-dev');
        expect(parseMountId('skill:diy-dev')).toEqual({ namespace: 'skill', key: 'diy-dev' });
        expect(parseMountId('')).toBeNull();
        expect(parseMountId('skill')).toBeNull();
        expect(parseMountId('skill:')).toBeNull();
        expect(parseMountId(':x')).toBeNull();
        expect(parseMountId('skill:a b')).toBeNull();
    });
});

describe('M3 initial 恢复', () => {
    it('未注册 namespace 的 id 先留着；注册后就能投值；坏 id 丢掉', () => {
        const layer = createMountLayer({ initial: ['skill:demo', 'bad', 'other:x'] });
        expect(layer.mounted()).toEqual(['other:x', 'skill:demo']);
        expect(layer.values()).toBeUndefined();
        layer.register('skill', { entries: () => [{ key: 'demo', read: () => '正文 v1' }] });
        expect(layer.values()).toEqual({ 'skill:demo': '正文 v1' });
    });
});

describe('M4 值现算：资源改值 / 给不出值', () => {
    it('read() 的返回值变了 ⇒ values() 跟着变（不用重挂）；undefined/null 不投', () => {
        let text: string | undefined = 'v1';
        const layer = createMountLayer();
        layer.register('skill', { entries: () => [{ key: 'demo', read: () => text }] });
        layer.mount('skill:demo');
        expect(layer.values()).toEqual({ 'skill:demo': 'v1' });
        text = 'v2';
        expect(layer.values()).toEqual({ 'skill:demo': 'v2' });
        text = undefined;
        expect(layer.values()).toBeUndefined();
    });
});

describe('M5 动态单元进 vars：挂载 / 改值 / 卸载落 null', () => {
    const schema = z.object({
        diy: z.string(),
        mounts: z.record(z.string(), z.unknown()).optional(),
    });
    const units = (nodes: Record<string, unknown>): string[] => {
        const node = nodes[MOUNTS_KEY] as { vars?: Record<string, unknown> } | undefined;
        const mounts = node?.vars ?? {};
        return [
            ...Object.keys(nodes).filter((k) => k !== MOUNTS_KEY),
            ...Object.keys(mounts).map((k) => childPathOf(`${MOUNTS_KEY}.vars`, k)),
        ];
    };

    it('挂载 ⇒ 只发这一条增量；改值 ⇒ 再发新值；卸载 ⇒ 单元消失落 null', () => {
        let text = '正文 v1';
        const layer = createMountLayer();
        layer.register('skill', { entries: () => [{ key: 'demo', read: () => text }] });

        const session = createContextSession({
            presentation: DEFAULT_PRESENTATION_STRATEGY,
            providers: [{ key: 'diy', provide: () => 'diy' }, layer.provider],
            schema,
            units,
        });
        session.open();
        expect(session.step().delta?.paths).toEqual([]); // 没挂 = 无变化
        session.commit();

        layer.mount('skill:demo');
        const on = session.step();
        expect(on.delta?.paths).toEqual([`mounts.vars['skill:demo']`]);
        expect(on.user).toContain('正文 v1');
        session.commit();

        text = '正文 v2';
        const changed = session.step();
        expect(changed.delta?.paths).toEqual([`mounts.vars['skill:demo']`]);
        expect(changed.user).toContain('正文 v2');
        session.commit();

        layer.unmount('skill:demo');
        const off = session.step();
        expect(off.delta?.paths).toEqual([`mounts.vars['skill:demo']`]);
        expect(off.user).toContain('"delete":true');
    });

    it('首轮就挂着（initial）⇒ system 的 vars 里就有那一条', () => {
        const layer = createMountLayer({ initial: ['skill:demo'] });
        layer.register('skill', { entries: () => [{ key: 'demo', read: () => '预挂正文' }] });
        const session = createContextSession({
            presentation: DEFAULT_PRESENTATION_STRATEGY,
            providers: [{ key: 'diy', provide: () => 'diy' }, layer.provider],
            schema,
            units,
        });
        expect(session.open().system).toContain('预挂正文');
    });
});

describe('M6 挂载上限与超限截断（Work #325 u6）', () => {
    it('小内容原样不截断；超 64KB 或 2000 行 → 截断并带说明', () => {
        const layer = createMountLayer();
        layer.register('skill', {
            entries: () => [
                { key: 'small', read: () => '短文本' },
                { key: 'manylines', read: () => Array.from({ length: 2005 }, (_, i) => `L${String(i)}`).join('\n') },
                { key: 'bigbytes', read: () => '汉'.repeat(30_000) },
            ],
        });
        layer.mount('skill:small');
        layer.mount('skill:manylines');
        layer.mount('skill:bigbytes');
        const values = layer.values() as Record<string, string>;
        expect(values['skill:small']).toBe('短文本');
        expect(values['skill:manylines']).toContain('挂载内容已截断');
        expect(values['skill:manylines']).toContain('64KB / 2000 行');
        expect(values['skill:bigbytes']).toContain('挂载内容已截断');
        // 截断后正文不超过上限（marker 之外）
        const markerAt = values['skill:bigbytes']!.indexOf('\n…[挂载内容已截断');
        expect(new TextEncoder().encode(values['skill:bigbytes']!.slice(0, markerAt)).length).toBeLessThanOrEqual(
            64 * 1024,
        );
    });

    it('对象型挂载（如 skill 的 {path,dir,content}）只截断超限的字符串字段并标 truncated', () => {
        const layer = createMountLayer({ limits: { maxBytes: 100, maxLines: 10 } });
        layer.register('skill', {
            entries: () => [
                { key: 'a', read: () => ({ path: '/x/SKILL.md', dir: '/x', content: 'x'.repeat(500) }) },
                { key: 'b', read: () => ({ path: '/y/SKILL.md', dir: '/y', content: '短' }) },
            ],
        });
        layer.mount('skill:a');
        layer.mount('skill:b');
        const values = layer.values() as Record<string, { path: string; content: string; truncated?: boolean }>;
        expect(values['skill:a']!.truncated).toBe(true);
        expect(values['skill:a']!.path).toBe('/x/SKILL.md');
        expect(values['skill:a']!.content).toContain('挂载内容已截断');
        expect(values['skill:b']!.truncated).toBeUndefined();
        expect(values['skill:b']!.content).toBe('短');
    });

    it('truncateMountText：多字节字符不被切坏（UTF-8 字节上限）', () => {
        const cut = truncateMountText('汉'.repeat(100), { maxBytes: 10, maxLines: 100 });
        expect(cut.truncated).toBe(true);
        expect(cut.text).not.toContain('\ufffd');
        expect(cut.text.startsWith('汉'.repeat(3))).toBe(true);
    });
});

describe('M7 autoMount：frontmatter auto-mount 的默认挂载', () => {
    it('只挂 autoMount=true 的项；已挂不重复、回调只通知一次', () => {
        const changes: string[][] = [];
        const layer = createMountLayer({ onChange: (ids) => changes.push([...ids]) });
        layer.register('skill', {
            entries: () => [
                { key: 'auto', read: () => 'A', autoMount: true },
                { key: 'manual', read: () => 'M' },
            ],
        });
        expect(layer.autoMount()).toEqual(['skill:auto']);
        expect(layer.list().find((item) => item.id === 'skill:auto')!.mounted).toBe(true);
        expect(layer.list().find((item) => item.id === 'skill:manual')!.mounted).toBe(false);
        expect(changes).toEqual([['skill:auto']]);
        // 已经挂上 ⇒ 再调一次不重复、不再回调
        expect(layer.autoMount()).toEqual([]);
        expect(changes).toHaveLength(1);
        expect(layer.values()).toEqual({ 'skill:auto': 'A' });
    });
});
