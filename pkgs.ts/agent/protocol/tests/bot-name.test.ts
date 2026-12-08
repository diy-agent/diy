// bot-name.test.ts —— bot 显示名的**唯一派生规则**（2026-12-08）。
//
// 为什么这条值得单开一个文件：这个 bug 的形状是「同一个 bot 同一时刻有两个名字」——
// 服务端用 `derivedName`（依附对象标题）、前端 `botsOf` 用 `profile.name`（出生模板名）。
// 界面 `AuthorName` 优先读前端那份、取不到再回落消息里的 `author.name` 快照，
// 三套来源混着用，用户看到的是「发言人名字不断切换」。
//
// 单测在这里锁的是**规则本身**（唯一一份）；两边都调它，就没有第二套可言。
// 「两边都调了」这件事由各自的调用点保证（服务端 bot-identities / 前端 store 的 botsOf）。

import { describe, expect, it } from 'vitest';

import { derivedBotNameOf } from '../src/room';

const task = (id: string, title: string) => ({ id, data: { title } });
const project = (id: string, name: string) => ({ id, data: { name } });

describe('derivedBotNameOf：名字属于依附对象，不来自出生模板', () => {
    it('任务 bot ⇒ 任务标题（改过名就用新名，这正是「不断切换」的那一维）', () => {
        const rooms = [task('01a255df', 'workflow接续工作')];
        expect(derivedBotNameOf({ domainType: 'task', domainId: '01a255df' }, rooms)).toBe('workflow接续工作');
    });

    it('项目 bot ⇒ 项目名（任务没有 title 时不该串到 name 上，反之亦然）', () => {
        const rooms = [project('proj:diy', 'diy')];
        expect(derivedBotNameOf({ domainType: 'project', domainId: 'proj:diy' }, rooms)).toBe('diy');
    });

    it('拿不到依附容器 ⇒ 空串（调用方回落 profile.name：全局助手 / 老数据）', () => {
        // 这是**故意**的：没有归属时不该编一个名字出来，让调用方决定兜底
        expect(derivedBotNameOf({ domainType: 'task', domainId: 'not-exist' }, [])).toBe('');
        expect(derivedBotNameOf({ domainType: 'task' }, [task('x', '某任务')])).toBe('');
    });

    it('工作流阶段 bot **不**走这条规则（名字是节点名，来自它自己的 profile）', () => {
        /*
         * 阶段 bot 的名字是「实现 / 评审」这类节点名，每个阶段一个 profile。
         * 如果拿它依附的房间标题当名字，会变成「<工作流标题> · dev」那种长串 ——
         * 2026-12-03 用户裁过：太长了，消息作者 / @ 补全全被撑满。
         */
        const rooms = [task('fl-01a25500-room', '很长的需求原话作为工作流标题')];
        expect(derivedBotNameOf({ domainType: 'flow-stage', domainId: 'fl-01a25500-room' }, rooms)).toBe('');
    });

    it('标题是空白 ⇒ 空串（回落模板名，而不是显示一串空格）', () => {
        const rooms = [task('t1', '   ')];
        expect(derivedBotNameOf({ domainType: 'task', domainId: 't1' }, rooms)).toBe('');
    });
});
