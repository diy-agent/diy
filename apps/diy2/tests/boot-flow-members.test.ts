// boot-flow-members.test.ts —— 启动装配遇到「多个阶段指向同一个 bot」时不能崩（2026-12-08）。
//
// 真实现场：`diy2 web` 起不来，栈是
//
//   Error: UNIQUE constraint failed: room_members.entity_id, room_members.bot_id
//       at Object.setMembers (.../db.ts)
//       at bootstrapRooms (.../app.ts)
//
// 根因不是数据脏，而是**默认配置就会长成这样**：`stageBotUse()` 的缺省值是 `owner`
// （`executor.data.use` 不写就是复用任务助手）。于是「默认模板的每个 bot 阶段」都指向同一个
// bot，`Object.values(run.bots)` 里同一个 id 出现多次，`room_members` 的主键
// `(entity_id, bot_id)` 一撞就是 ERR_SQLITE_ERROR 1555 —— 整个进程退出。
//
// 这个测试守两层（都改过，任一层回退都要红）：
//   ① 库层 `setMembers` 收到重复 id 不抛（唯一写入口兜底）；
//   ② 启动装配 `bootstrapRooms()` 能把这种房间实例化出来，成员是去重后的那一批。

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { openStore, newEntityId, type FlowRun } from '@diy-agent/entity-runtime';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createDiy2App } from '../server/app';
import { resolveConfig } from '../server/config';

const moduleDir = join(import.meta.dirname, '..');
let home = '';

beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'diy2-boot-flow-'));
});

afterEach(() => {
    rmSync(home, { recursive: true, force: true });
});

/** 一条 `use: owner` 形态的 run：两个 bot 阶段都指向任务助手（`stageBotUse` 的缺省） */
function ownerRun(taskId: string, roomId: string, ownerBotId: string): FlowRun {
    return {
        id: 'fl-owner-1',
        ownerType: 'task',
        ownerId: taskId,
        title: '默认模板的一次跑法',
        specId: 'dev-review',
        specVersion: 1,
        stages: [
            { id: 'dev', name: '实现', executor: { type: 'bot', data: { instruction: '做' } } },
            { id: 'review', name: '评审', executor: { type: 'bot', data: { instruction: '审' } } },
            { id: 'verify', name: '验证', executor: { type: 'human' } },
            { id: 'end', name: '结束', executor: { type: 'end' } },
        ],
        currentStage: 'dev',
        status: 'running',
        reason: null,
        gear: 'auto',
        doc: '',
        acceptance: [],
        history: [],
        roomId,
        // ★ 两个阶段同一个 bot：这正是真库 fl-01a25500 的形状
        bots: { dev: ownerBotId, review: ownerBotId },
        round: 0,
        createdAt: 1,
        updatedAt: 1,
    };
}

describe('启动装配：工作流房间的成员里有重复 bot 时不能崩', () => {
    it('`use: owner` 让多个阶段指向同一个 bot 时，bootstrapRooms 仍能起来', async () => {
        /*
         * 数据根里先造一条真实形状的库：任务 + 它的 owner bot + 一条 run。
         * 这一步必须在 createDiy2App 之前做完并关掉连接（两个 DatabaseSync 同时写会 BUSY）。
         */
        const fixture = openStore(join(home, 'diy2.db'));
        const taskId = newEntityId();
        try {
            fixture.upsertBotProfile({
                id: 'profile-task',
                type: 'task',
                name: '任务助手',
                color: '#a1a1aa',
                instructions: '',
                modelKey: null,
                reasoningEffort: null,
                createdAt: 1,
                updatedAt: 1,
            });
            fixture.saveProject({ id: 'proj:boot', name: '项目', workspace: '/tmp' });
            fixture.saveTask({
                id: taskId,
                title: '父任务',
                summary: '',
                body: '',
                projectId: 'proj:boot',
                workspace: '/tmp',
                status: 'open',
                closedAt: null,
                pinnedAt: null,
            });
            const ownerBotId = fixture.ensureBot('task', taskId);
            if (ownerBotId === undefined) throw new Error('ensureBot 没建出任务助手');
            const roomId = 'fl-owner-1-room';
            fixture.saveFlowRun(ownerRun(taskId, roomId, ownerBotId));
            // 房间身份行（`listRooms` 从 flow_runs 读回来，但 entities 也得有它）
            fixture.saveRoom({ id: roomId, type: 'workflow', data: {}, members: [] });
        } finally {
            fixture.db.close();
        }

        // 这里以前直接抛 UNIQUE constraint failed，进程退出。
        const app = await createDiy2App({
            config: await resolveConfig({ moduleDir, mode: 'development', overrides: { home } }),
            webDir: null,
        });
        app.close();

        // 关掉之后再开一条连接读库（与 seed-boot.test.ts 同一套手法）：
        // 装配期真正落进库的东西才是「重启后还在」的东西
        const store = openStore(join(home, 'diy2.db'));
        try {
            const flowRoom = store.listRooms().find((room) => room.id === 'fl-owner-1-room');
            expect(flowRoom).toBeDefined();
            // 成员去重后只剩 owner 一个（两个阶段都指向它）
            expect(flowRoom?.members.map((member) => member.botId)).toHaveLength(1);
        } finally {
            store.db.close();
        }
    });
});
