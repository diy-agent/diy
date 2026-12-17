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
    it('挂载 ⇒ 增量只发那一条；卸载 ⇒ null；system help 里说明 mounts 节', () => {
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
        expect(on.delta?.paths).toEqual(["mounts['skill:demo']"]);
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
        expect(rebuilt).toContain("'skill:demo':");
        expect(rebuilt).toContain('技能正文 v1');

        layer.unmount('skill:demo');
        const off = ctx.step();
        expect(off.delta?.paths).toEqual(["mounts['skill:demo']"]);
        expect(off.user).toContain('null');
    });
});

describe('R2 挂载集落盘', () => {
    it('写回再读回原样；路径在 <home>/mounts/<房间>.json', () => {
        const home = tmp();
        saveMountedIds(home, 'chat:1', ['skill:demo', 'file:a.md']);
        expect(readFileSync(mountsFileOf(home, 'chat:1'), 'utf-8')).toContain('skill:demo');
        expect(loadMountedIds(home, 'chat:1')).toEqual(['skill:demo', 'file:a.md']);
    });

    it('坏文件 / 不存在 → 空数组；没有 home → 空且不落盘', () => {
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
