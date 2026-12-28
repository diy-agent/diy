// jobsChip.test.tsx —— 后台任务面板的来源解析与按会话收窄（u67）。
//
// 面板合并后入口只在标题栏（JobsPanel），按「当前会话 / 全部会话」过滤；
// 表格的启动来源列由 `jobSourceOf` 判定（全局 bot / 系统级 job / 项目 / 任务）。

import type { JobRunRow } from '@diy-agent/chat-transport-rpc';
import { describe, expect, it } from 'vitest';

import type { Chat } from '../src/model';
import { belongsToChat, jobSourceOf } from '../src/components/JobsChip';

const chatOf = (over: Partial<Chat> & { id: string; type: string }): Chat =>
    ({ id: over.id, type: over.type, botId: 'b', ...over }) as Chat;

describe('jobSourceOf —— 启动来源列', () => {
    const project = chatOf({ id: 'proj:diy', type: 'project', name: 'diy' });
    const task = chatOf({
        id: 'task-1',
        type: 'task',
        title: '修输入框按钮',
        projectId: 'proj:diy',
        number: 85,
    });
    const globalChat = chatOf({ id: 'global:assistant', type: 'global', title: '全局助手' });
    const chats = [project, task, globalChat];
    const rowOf = (origin?: { taskUri: string; turnId?: string }): JobRunRow => ({
        id: 'r-1',
        state: 'running',
        startedAt: 0,
        durationMs: 1_000,
        command: 'echo hi',
        cwd: '/tmp',
        logPath: '/tmp/out.log',
        ...(origin === undefined ? {} : { origin }),
    });

    it('任务：显示「项目名/任务名」，可点击导航到任务页', () => {
        const source = jobSourceOf(rowOf({ taskUri: 'task-1#bot-a' }), chats);
        expect(source.kind).toBe('task');
        expect(source.projectName).toBe('diy');
        expect(source.taskName).toBe('修输入框按钮');
        expect(source.label).toBe('diy/修输入框按钮');
        expect(source.chatId).toBe('task-1');
        expect(source.href).toBe('/work/task-1'); // 批 11 / u43：Work 页 /work/<taskId>
    });

    it('项目：项目名 + 项目页链接', () => {
        const source = jobSourceOf(rowOf({ taskUri: 'proj:diy#bot-a' }), chats);
        expect(source.kind).toBe('project');
        expect(source.label).toBe('diy');
        expect(source.href).toBe('/project/diy');
    });

    it('全局 bot：global 容器与 page-assistant 都归全局 bot', () => {
        expect(jobSourceOf(rowOf({ taskUri: 'global:assistant#b1' }), chats).kind).toBe('global');
        expect(jobSourceOf(rowOf({ taskUri: 'global:assistant#b1' }), chats).label).toBe('全局 bot');
        expect(jobSourceOf(rowOf({ taskUri: 'page-assistant#b1' }), chats).kind).toBe('global');
    });

    it('系统级 job：没有 origin / 房间已不在列表里', () => {
        expect(jobSourceOf(rowOf(), chats)).toMatchObject({ kind: 'system', label: '系统级 job' });
        expect(jobSourceOf(rowOf({ taskUri: 'gone-chat#b1' }), chats)).toMatchObject({
            kind: 'system',
            label: '系统级 job',
        });
    });
});

describe('belongsToChat —— 按 origin.taskUri 首段收窄', () => {
    const chatId = '01a2091d-a9b0-7747-aacc-0b53dd48ee4c';

    const rowOf = (origin?: { taskUri: string; turnId?: string }): JobRunRow => ({
        id: 'r-1',
        state: 'exited',
        startedAt: 0,
        durationMs: 1_000,
        command: 'echo hi',
        cwd: '/tmp',
        logPath: '/tmp/out.log',
        ...(origin === undefined ? {} : { origin }),
    });

    it('同房间（新 uuid 形态）→ 算本房间的', () => {
        expect(belongsToChat(rowOf({ taskUri: `${chatId}#bot-1` }), chatId)).toBe(true);
    });

    it('别的房间 → 不算（多任务并行时不看别人的活）', () => {
        // 旧形态 `task-mwjddcy0` 同样是房间 id（在 rooms_v0 里查得到）
        expect(belongsToChat(rowOf({ taskUri: 'task-mwjddcy0#bot-2' }), chatId)).toBe(false);
    });

    it('# 后面的 bot id 不参与判定（同房间换个 bot 仍算）', () => {
        expect(belongsToChat(rowOf({ taskUri: `${chatId}#bot-anything` }), chatId)).toBe(true);
    });

    it('首屏还没定位到房间（chatId 空）→ 不滤，否则历史全没了', () => {
        expect(belongsToChat(rowOf({ taskUri: 'task-x#bot-1' }), '')).toBe(true);
    });

    it('没有 origin → 不滤（归属未知时宁可多显示）', () => {
        expect(belongsToChat(rowOf(), chatId)).toBe(true);
    });
});
