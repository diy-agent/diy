// cwd.test.ts —— 房间的工具默认目录：回退链**顺序本身就是语义**（u216）。
//
// 2026-12-08 用户裁「项目目录优先」：`config.workDir`（进程启动目录）从第 ② 位
// 挪到最后。这条改动的代价是明知的 —— 2026-12-05 那条「在哪个目录起的 lab，
// bot 就在哪个目录干活」不再成立；补偿是 `bash({ cwd })`（#788）。
//
// 所以这个测试锁的不是实现细节，是**谁压过谁**：
//   ① 房间 data.dir 永远第一；
//   ② 项目 / 任务目录压过进程启动目录（本次改动）；
//   ③ 都没有时才落到进程启动目录（兜底仍然在，不然发布形态下会彻底没有 cwd）。
//
// 纯函数不用起服务：`cwdOfRoom` 只吃 `CwdDeps`，字面量就能构造现场。

import { homedir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { cwdOfRoom, type CwdDeps } from '../server/cwd';

/** 一个空 deps：所有数据源都「没有」 */
function deps(over: Partial<CwdDeps> = {}): CwdDeps {
    return {
        launchDir: undefined,
        roomData: () => undefined,
        projectDir: () => undefined,
        taskDir: () => undefined,
        ...over,
    };
}

/** 造一个房间（只填 cwdOfRoom 会读的字段） */
function room(type: string, data: Record<string, unknown>) {
    return { id: `r-${type}`, type, data, members: [] } as never;
}

const home = (...p: string[]): string => join(homedir(), ...p);

describe('cwdOfRoom：回退链顺序（u216）', () => {
    it('① 房间自己的 data.dir 永远第一 —— 项目 / 启动目录都压不过它', () => {
        const dir = cwdOfRoom(room('task', { dir: '/tmp/explicit', projectId: 'p1' }), {
            ...deps({ launchDir: '/tmp/launch', projectDir: () => '/tmp/project' }),
        });
        expect(dir).toBe('/tmp/explicit');
    });

    it('② 工作流房：所属项目目录**压过**进程启动目录（本次裁定）', () => {
        // 现场：从主仓起的 lab（launch=/Users/ccc/git/diy/diy），而 run 属于某个项目
        const dir = cwdOfRoom(room('workflow', { ownerType: 'project', ownerId: 'proj:dev' }), {
            ...deps({
                launchDir: '/tmp/main-repo',
                roomData: (id) => (id === 'proj:dev' ? { data: { dir: '/tmp/dev-repo' } } : undefined),
            }),
        });
        expect(dir).toBe('/tmp/dev-repo');
    });

    it('② 工作流房：owner 是 task 时用任务的 workspace，也压过启动目录', () => {
        const dir = cwdOfRoom(room('workflow', { ownerType: 'task', ownerId: 'task:1' }), {
            ...deps({ launchDir: '/tmp/main-repo', taskDir: (id) => (id === 'task:1' ? '~/work/repo' : undefined) }),
        });
        expect(dir).toBe(home('work', 'repo'));
    });

    it('② 老数据：没有 ownerType 时退回 taskId 字段（仍然压过启动目录）', () => {
        const dir = cwdOfRoom(room('workflow', { taskId: 'task:old' }), {
            ...deps({ launchDir: '/tmp/main-repo', taskDir: () => '/tmp/old-task' }),
        });
        expect(dir).toBe('/tmp/old-task');
    });

    it('③ 任务房：父项目目录压过启动目录', () => {
        const dir = cwdOfRoom(room('task', { projectId: 'proj:1' }), {
            ...deps({ launchDir: '/tmp/main-repo', projectDir: () => '/tmp/project' }),
        });
        expect(dir).toBe('/tmp/project');
    });

    it('④ 兜底：全都查不到时才用进程启动目录（这一步不删，发布形态靠它）', () => {
        const dir = cwdOfRoom(room('workflow', { ownerType: 'project', ownerId: 'proj:gone' }), {
            ...deps({ launchDir: '/tmp/main-repo' }),
        });
        expect(dir).toBe('/tmp/main-repo');
    });

    it('④ 连启动目录都没有 → undefined（调用方自己决定没有 cwd 怎么办）', () => {
        expect(cwdOfRoom(room('workflow', {}), deps())).toBeUndefined();
    });

    it('`~/x` 一律展开成真的家目录（不能把波浪号交给 spawn）', () => {
        const dir = cwdOfRoom(room('task', { dir: '~/git/diy' }), deps());
        expect(dir).toBe(home('git', 'diy'));
    });

    it('空串当成「没有」，不是「就在当前目录」', () => {
        const dir = cwdOfRoom(room('task', { dir: '', projectId: 'p1' }), {
            ...deps({ projectDir: () => '/tmp/project' }),
        });
        expect(dir).toBe('/tmp/project');
    });
});
