// mounts.test.ts —— 房间的挂载接入（u15）：context 的 mounts 节 + 挂载集落盘。
//
// 判据：
//   R1 挂载项是动态单元（`mounts['skill:demo']`）：挂载走增量、卸载落 null、system help 有 mounts 说明
//   R2 挂载集落盘在 `<home>/mounts/<房间>.json`：读回原样、坏文件当空、没有 home 不落盘
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { createMountLayer } from '@diy-agent/context';

import { loadMountedIds, mountsFileOf, saveMountedIds } from '../src/mount-store';
import { registerSkillNamespace, skillValueOf } from '../src/skill-mount';
import { createChatContext } from '../src/system-context';
import { clearWatchCache } from '../src/watch-cache';

const dirs: string[] = [];
function tmp(): string {
    const dir = mkdtempSync(join(tmpdir(), 'entity-mount-'));
    dirs.push(dir);
    return dir;
}
afterEach(() => {
    clearWatchCache();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('R1 mounts 节走动态单元', () => {
    it('挂载 ⇒ 增量只发那一条；卸载 ⇒ null；system help 里说明 mounts 节', async () => {
        const layer = createMountLayer();
        layer.register('skill', { entries: () => [{ key: 'demo', read: () => '技能正文 v1' }] });
        const ctx = createChatContext({
            spec: { id: 'chat:m', type: 'project', data: { name: '挂载测试' } },
            cwd: tmp(),
            skillsRoot: join(tmp(), 'agents'),
            mounts: layer,
        });
        const open = ctx.open();
        expect(open.system).not.toMatch(/^mounts:/m);
        ctx.commit();

        layer.mount('skill:demo');
        const on = ctx.step();
        expect(on.delta?.paths).toEqual(["mounts.vars['skill:demo']"]);
        expect(on.user).toContain('技能正文 v1');
        ctx.commit();

        // 新段（重启 / 压缩后重建 system）：help 里有 mounts 这一节（pruneSchemaDoc 修后），
        // vars 全量里也有挂着的值
        const rebuilt = createChatContext({
            spec: { id: 'chat:m', type: 'project', data: { name: '挂载测试' } },
            cwd: tmp(),
            skillsRoot: join(tmp(), 'agents'),
            mounts: layer,
        }).open().system;
        expect(rebuilt).toContain('挂载的上下文资源');
        expect(rebuilt).toContain('"skill:demo":');
        expect(rebuilt).toContain('技能正文 v1');

        layer.unmount('skill:demo');
        const off = ctx.step();
        expect(off.delta?.paths).toEqual(["mounts.vars['skill:demo']"]);
        // 卸载后 mounts 单元仍在（节点还带着 help），删的是它的 vars
        expect(off.delta?.updates).toEqual({
            mounts: { changes: [{ path: ['vars'], delete: true }] },
        });
        expect(off.user).toContain('"delete":true');
    });
});

describe('R2 挂载集落盘', () => {
    it('写回再读回原样；路径在 <home>/mounts/<房间>.json', async () => {
        const home = tmp();
        saveMountedIds(home, 'chat:1', ['skill:demo', 'file:a.md']);
        expect(readFileSync(mountsFileOf(home, 'chat:1'), 'utf-8')).toContain('skill:demo');
        expect(loadMountedIds(home, 'chat:1')).toEqual(['skill:demo', 'file:a.md']);
    });

    it('坏文件 / 不存在 → 空数组；没有 home → 空且不落盘', async () => {
        const home = tmp();
        expect(loadMountedIds(home, 'chat:none')).toEqual([]);
        const file = mountsFileOf(home, 'chat:bad');
        mkdirSync(join(home, 'mounts'), { recursive: true });
        writeFileSync(file, '{坏 json');
        expect(loadMountedIds(home, 'chat:bad')).toEqual([]);
        writeFileSync(file, JSON.stringify({ not: 'array' }));
        expect(loadMountedIds(home, 'chat:bad')).toEqual([]);

        expect(loadMountedIds(undefined, 'chat:x')).toEqual([]);
        expect(() => saveMountedIds(undefined, 'chat:x', ['skill:a'])).not.toThrow();
    });
});

describe('R3 skill 命名空间（u16）', () => {
    it('可挂项 = catalog；挂载后的值 = 纯 YAML 结构化 { path, dir, content }（无 XML 块）', async () => {
        const root = tmp();
        const dir = join(root, '.agents', 'skills', 'demo');
        mkdirSync(dir, { recursive: true });
        writeFileSync(
            join(dir, 'SKILL.md'),
            '---\nname: demo\ndescription: 演示技能\n---\n\n# demo\n\n先看 references/x.md 再动手。\n',
            'utf-8',
        );
        const layer = createMountLayer();
        registerSkillNamespace(layer, { cwd: root, skillsRoot: join(root, 'agents-global') });
        expect(layer.list().map((row) => row.id)).toContain('skill:demo');
        expect(layer.list().find((row) => row.id === 'skill:demo')?.desc).toBe('演示技能');

        expect(layer.mount('skill:demo')).toEqual({ ok: true });
        const value = layer.values()?.['skill:demo'] as { path?: string; dir?: string; content?: string } | undefined;
        expect(value).toEqual({
            path: join(dir, 'SKILL.md'),
            dir,
            content: expect.stringContaining('先看 references/x.md 再动手。') as unknown as string,
        });
        expect(value?.content).not.toContain('description: 演示技能');
        expect(value?.content).not.toContain('<skill');

        expect(skillValueOf({ path: join(dir, 'SKILL.md'), baseDir: dir })).toMatchObject({
            path: join(dir, 'SKILL.md'),
            dir,
        });
        expect(layer.unmount('skill:demo')).toEqual({ ok: true });
        expect(layer.values()).toBeUndefined();
    });
});

describe('R4 skill 扩展字段 auto-mount + 挂载上限（Work #325 u2/u6）', () => {
    it('frontmatter 写 auto-mount: true 的技能 → autoMount() 自动挂上；没写的不会自动挂', async () => {
        const root = tmp();
        const skillsRoot = join(root, 'agents');
        const writeSkill = (name: string, extra: string): void => {
            const dir = join(skillsRoot, 'skills', name);
            mkdirSync(dir, { recursive: true });
            writeFileSync(
                join(dir, 'SKILL.md'),
                `---\nname: ${name}\ndescription: ${name} 的说明\n${extra}---\n\n# ${name}\n正文\n`,
                'utf-8',
            );
        };
        writeSkill('auto-skill', 'auto-mount: true\n');
        writeSkill('manual-skill', '');
        const layer = createMountLayer();
        registerSkillNamespace(layer, { cwd: root, skillsRoot });
        expect(layer.mounted()).toEqual([]);
        expect(layer.autoMount()).toEqual(['skill:auto-skill']);
        expect(layer.mounted()).toEqual(['skill:auto-skill']);
        const value = layer.values()?.['skill:auto-skill'] as { content?: string } | undefined;
        expect(value?.content).toContain('正文');
        expect(layer.values()?.['skill:manual-skill']).toBeUndefined();
    });

    it('大技能挂载超限时截断（按宿主传的 limits；同 read 工具 64KB / 2000 行规格）', async () => {
        const root = tmp();
        const skillsRoot = join(root, 'agents');
        const dir = join(skillsRoot, 'skills', 'huge');
        mkdirSync(dir, { recursive: true });
        writeFileSync(
            join(dir, 'SKILL.md'),
            `---\nname: huge\ndescription: 大技能\n---\n\n${'x'.repeat(500)}\n`,
            'utf-8',
        );
        const layer = createMountLayer({ limits: { maxBytes: 100, maxLines: 50 } });
        registerSkillNamespace(layer, { cwd: root, skillsRoot });
        layer.mount('skill:huge');
        const value = layer.values()?.['skill:huge'] as { content?: string; truncated?: boolean } | undefined;
        expect(value?.truncated).toBe(true);
        expect(value?.content).toContain('挂载内容已截断');
    });
});
