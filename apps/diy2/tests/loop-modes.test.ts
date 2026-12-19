// loop-modes.test.ts —— Loop 工作模式的存储与 CRUD（`<home>/loop-modes.json`）。
//
// 锁：新建（自动发 `mode-xxxxxx`）/ 编辑 / 删除 / 重启后读回；内置 id 不可占、不可改、不可删；
// 名称与文本不能为空；清单视图 = 内置（open / dev-review）+ 自定义。

import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
    LOOP_MODES_FILE,
    loopModeViewsOf,
    readLoopModes,
    removeLoopMode,
    saveLoopMode,
} from '../server/loop-modes';

describe('loop-modes 存储与 CRUD', () => {
    let home: string;

    beforeEach(async () => {
        home = await mkdtemp(join(tmpdir(), 'loop-modes-test-'));
    });

    afterEach(async () => {
        await rm(home, { recursive: true, force: true });
    });

    it('空目录读数 = []；新建落盘 mode-xxxxxx，重启（重新读）仍在', async () => {
        expect(await readLoopModes(home)).toEqual([]);
        const saved = await saveLoopMode(home, { name: ' 研究模式 ', text: '  每轮调研一个小问题  ' });
        expect(saved.mode.name).toBe('研究模式');
        expect(saved.mode.text).toBe('每轮调研一个小问题');
        expect(saved.mode.id).toMatch(/^mode-[0-9a-f]{6}$/);
        expect(await readLoopModes(home)).toEqual([saved.mode]);
        const raw = JSON.parse(await readFile(join(home, LOOP_MODES_FILE), 'utf8')) as { modes: unknown };
        expect(raw.modes).toEqual([saved.mode]);
    });

    it('编辑已有模式（同 id 就地覆盖，不追加）；删除只删命中那条', async () => {
        const a = (await saveLoopMode(home, { name: 'A', text: '文本 A' })).mode;
        const b = (await saveLoopMode(home, { name: 'B', text: '文本 B' })).mode;
        const edited = await saveLoopMode(home, { id: a.id, name: 'A2', text: '文本 A2' });
        expect(edited.mode).toEqual({ id: a.id, name: 'A2', text: '文本 A2' });
        expect(edited.modes.map((mode) => mode.id)).toEqual([a.id, b.id]);
        const rest = await removeLoopMode(home, a.id);
        expect(rest.map((mode) => mode.id)).toEqual([b.id]);
        await expect(removeLoopMode(home, a.id)).rejects.toThrow('没有这个 loop 模式');
    });

    it('校验：空名称 / 空文本 / 占内置 id / 改删内置 都被拒', async () => {
        await expect(saveLoopMode(home, { name: '  ', text: 'x' })).rejects.toThrow('模式名称不能为空');
        await expect(saveLoopMode(home, { name: 'x', text: '   ' })).rejects.toThrow('模式文本不能为空');
        await expect(saveLoopMode(home, { id: 'open', name: 'x', text: 'y' })).rejects.toThrow('内置');
        await expect(saveLoopMode(home, { id: 'dev-review', name: 'x', text: 'y' })).rejects.toThrow('内置');
        await expect(saveLoopMode(home, { id: 'Bad Id', name: 'x', text: 'y' })).rejects.toThrow('不合法');
        await expect(removeLoopMode(home, 'open')).rejects.toThrow('内置');
    });

    it('清单视图 = 内置（open / dev-review）+ 自定义（标 builtin: false）', async () => {
        const custom = (await saveLoopMode(home, { name: '评审模式', text: '评审文本' })).mode;
        const views = loopModeViewsOf('缺省文本', await readLoopModes(home));
        expect(views.slice(0, 2).map((mode) => mode.id)).toEqual(['open', 'dev-review']);
        expect(views[0]).toMatchObject({ id: 'open', name: 'Loop 模式', text: '缺省文本', builtin: true });
        expect(views[1]).toMatchObject({ id: 'dev-review', builtin: true });
        expect(views[2]).toMatchObject({ id: custom.id, name: '评审模式', builtin: false });
    });
});
