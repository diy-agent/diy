// system-stability.test.ts —— 自测：**任何变量更新都不改写 system**（不破前缀缓存）。
//
// 为什么要有它（2026-12-11 用户）：「我无法验收，没有监控工具 —— 你自己自测确认一下，
// 确认是否有 system 消息被改写破坏缓存的情况，并验证哪些变量可以更新，更新了啥」。
//
// 判据（一条 it 一个单元）：
//   1. 真装配（createChatContext + 真文件系统），记 open() 时 system 的 sha256；
//   2. 改这个单元 → `step().user` **非空**（变化确实发出去了），`ctx.system` 的 hash **不变**；
//   3. 改回去 → 同样：增量非空、system 仍等于最初的 hash。
//
// 覆盖 20 个可更新单元；3 个构造期常量（diy / cwd / task.uri）不在此列 —— 换它们 =
// 换会话，system 本来就该重建（见最后一条 it 说明）。

import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { createChatContext, type ChatContextOptions } from '../src/system-context';
import type { BatchFacts } from '@diy-agent/work';
import { clearWatchCache } from '../src/watch-cache';

const dirs: string[] = [];
function tmp(prefix = 'stable-'): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    dirs.push(dir);
    return dir;
}
afterEach(() => {
    clearWatchCache();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const hash = (text: string): string => createHash('sha256').update(text).digest('hex');

interface Member {
    id: string;
    name: string;
    key: string;
    main: boolean;
}
interface Env {
    repo: string;
    skillsRoot: string;
    spec: { id: string; type: 'task'; data: Record<string, unknown> };
    members: Member[];
    journal: Array<{ seq: number; at: number; kind: string; text: string }>;
    facts: Array<{ id: string; requirement: string; status: 'open'; seq: number; parent: string | null }>;
    batches: BatchFacts[];
    self: { window?: { used: number; limit: number; ratio: number }; last?: { output: number } };
    dirs: { project?: string; home?: string };
}

function fixture(): Env {
    const repo = tmp();
    writeFileSync(join(repo, 'AGENTS.md'), '仓库规则：改代码先开 worktree。\n');
    const kbFile = join(repo, '.diy', 'knowledge', 'tool', 'tool.md');
    mkdirSync(dirname(kbFile), { recursive: true });
    writeFileSync(kbFile, '---\ndesc: 工具主题\n---\n\n## cdp\n\n走 CDP\n');
    mkdirSync(join(repo, 'docs', 'plans'), { recursive: true });
    writeFileSync(join(repo, 'docs', 'plans', 'a.md'), '# 甲设计稿\n');

    const skillsRoot = tmp('skills-');
    const skillFile = join(skillsRoot, 'skills', 'demo1', 'SKILL.md');
    mkdirSync(dirname(skillFile), { recursive: true });
    writeFileSync(skillFile, '---\nname: demo1\ndescription: 演示技能\n---\n\n正文\n');

    return {
        repo,
        skillsRoot,
        spec: {
            id: 'task:t-1',
            type: 'task',
            data: { title: '任务一', status: 'open', body: '第一版正文', dir: repo, module: 'm1' },
        },
        members: [{ id: 'b1', name: '甲', key: 'b1', main: true }],
        journal: [{ seq: 1, at: 1, kind: 'decision', text: '第一条决定' }],
        facts: [{ id: 'u1', requirement: '第一条需求', status: 'open', seq: 1, parent: null }],
        batches: [
            {
                id: '1',
                title: '一批',
                status: 'in_progress',
                requirements: ['u1'],
                plan: '',
                todos: [],
                accept: '',
                invariant: '',
                git: { worktree: '', branch: '', pr: '' },
                notes: [],
            },
        ],
        self: { window: { used: 100, limit: 1000, ratio: 10 }, last: { output: 3 } },
        dirs: { project: repo, home: join(repo, 'home') },
    };
}

function make(env: Env): ReturnType<typeof createChatContext> {
    const opts: ChatContextOptions = {
        spec: env.spec as never,
        cwd: env.repo,
        skillsRoot: env.skillsRoot,
        home: join(env.repo, '.app'),
        members: () => env.members,
        journal: () => env.journal as never,
        requirements: () => ({ requirements: env.facts as never, batches: env.batches }),
        self: () => env.self as never,
        dirs: env.dirs,
    };
    return createChatContext(opts);
}

interface Case {
    /** 单元名（与 PLACE_CANDIDATES 的 path 对齐） */
    name: string;
    mutate: (env: Env) => void;
    revert: (env: Env) => void;
    /** 增量里应当出现的字串（证明「更新了啥」真的发出去了） */
    expect: string;
}

const CASES: Case[] = [
    {
        name: 'task.title',
        mutate: (env) => (env.spec.data['title'] = '任务二'),
        revert: (env) => (env.spec.data['title'] = '任务一'),
        expect: '任务二',
    },
    {
        name: 'task.state',
        mutate: (env) => (env.spec.data['status'] = 'closed'),
        revert: (env) => (env.spec.data['status'] = 'open'),
        expect: 'closed',
    },
    {
        name: 'task.body',
        mutate: (env) => (env.spec.data['body'] = '第二版正文'),
        revert: (env) => (env.spec.data['body'] = '第一版正文'),
        expect: '第二版正文',
    },
    {
        name: 'task.parent',
        mutate: (env) => (env.spec.data['parent'] = 'task:t-0'),
        revert: (env) => (env.spec.data['parent'] = ''),
        expect: 'task:t-0',
    },
    {
        name: 'task.created',
        mutate: (env) => (env.spec.data['created'] = '2026-12-11'),
        revert: (env) => (env.spec.data['created'] = ''),
        expect: '2026-12-11',
    },
    {
        name: 'task.updated',
        mutate: (env) => (env.spec.data['updated'] = '2026-12-12'),
        revert: (env) => (env.spec.data['updated'] = ''),
        expect: '2026-12-12',
    },
    {
        name: 'task.change_type',
        mutate: (env) => (env.spec.data['changeType'] = 'fix'),
        revert: (env) => (env.spec.data['changeType'] = ''),
        expect: 'fix',
    },
    {
        name: 'task.module',
        mutate: (env) => (env.spec.data['module'] = 'm2'),
        revert: (env) => (env.spec.data['module'] = 'm1'),
        expect: 'm2',
    },
    {
        name: 'task.priority',
        mutate: (env) => (env.spec.data['priority'] = 'P0'),
        revert: (env) => (env.spec.data['priority'] = ''),
        expect: 'P0',
    },
    {
        name: 'task.persona',
        mutate: (env) => (env.spec.data['persona'] = 'p1'),
        revert: (env) => (env.spec.data['persona'] = ''),
        expect: 'p1',
    },
    {
        name: 'task.dir',
        mutate: (env) => (env.spec.data['dir'] = join(env.repo, 'sub')),
        revert: (env) => (env.spec.data['dir'] = env.repo),
        expect: 'sub',
    },
    {
        name: 'agent_md_chain',
        mutate: (env) => writeFileSync(join(env.repo, 'AGENTS.md'), '仓库规则 v2：改代码先开 worktree。\n'),
        revert: (env) => writeFileSync(join(env.repo, 'AGENTS.md'), '仓库规则：改代码先开 worktree。\n'),
        expect: 'v2',
    },
    {
        name: 'skills',
        mutate: (env) => {
            const file = join(env.skillsRoot, 'skills', 'demo2', 'SKILL.md');
            mkdirSync(dirname(file), { recursive: true });
            writeFileSync(file, '---\nname: demo2\ndescription: 第二个技能\n---\n\n正文\n');
        },
        revert: (env) => rmSync(join(env.skillsRoot, 'skills', 'demo2'), { recursive: true, force: true }),
        expect: 'demo2',
    },
    {
        name: 'kb',
        mutate: (env) =>
            writeFileSync(
                join(env.repo, '.diy', 'knowledge', 'tool', 'tool.md'),
                '---\ndesc: 工具主题（改过）\n---\n\n## cdp\n\n走 CDP\n',
            ),
        revert: (env) =>
            writeFileSync(
                join(env.repo, '.diy', 'knowledge', 'tool', 'tool.md'),
                '---\ndesc: 工具主题\n---\n\n## cdp\n\n走 CDP\n',
            ),
        expect: '改过',
    },
    {
        name: 'docs',
        // docs 根下一级的 md 文件就是一个 key（值 = 标题）；目录则值 = 篇数
        mutate: (env) => writeFileSync(join(env.repo, 'docs', 'guide.md'), '# 乙设计稿\n'),
        revert: (env) => rmSync(join(env.repo, 'docs', 'guide.md'), { force: true }),
        expect: '乙设计稿',
    },
    {
        name: 'chat.members',
        mutate: (env) => env.members.push({ id: 'b2', name: '乙', key: 'b2', main: false }),
        revert: (env) => env.members.pop(),
        expect: '乙',
    },
    {
        name: 'dirs',
        mutate: (env) => (env.dirs.home = join(env.repo, 'home2')),
        revert: (env) => (env.dirs.home = join(env.repo, 'home')),
        expect: 'home2',
    },
    {
        name: 'journal',
        mutate: (env) => env.journal.push({ seq: 2, at: 2, kind: 'pitfall', text: '第二条日志' }),
        revert: (env) => env.journal.pop(),
        expect: '第二条日志',
    },
    {
        name: 'requirements',
        mutate: (env) => {
            env.facts.push({ id: 'u2', requirement: '第二条需求', status: 'open', seq: 2, parent: null });
            (env.batches[0]!.requirements as string[]).push('u2');
        },
        revert: (env) => {
            env.facts.pop();
            (env.batches[0]!.requirements as string[]).pop();
        },
        expect: '第二条需求',
    },
    {
        name: 'self',
        mutate: (env) => (env.self = { window: { used: 500, limit: 1000, ratio: 50 }, last: { output: 9 } }),
        revert: (env) => (env.self = { window: { used: 100, limit: 1000, ratio: 10 }, last: { output: 3 } }),
        expect: '500',
    },
];

describe('任何变量更新都不改写 system（前缀缓存不破）', () => {
    for (const item of CASES) {
        it(`${item.name}：改一次与改回去，system 逐字不变、两次增量都非空`, () => {
            const env = fixture();
            const ctx = make(env);
            const opened = ctx.open();
            const h0 = hash(opened.system);
            // 首轮没变化 ⇒ 不产增量（system 里已经是全量）
            expect(ctx.step().user).toBe('');
            ctx.commit();

            item.mutate(env);
            clearWatchCache();
            const forward = ctx.step();
            expect(forward.user).not.toBe('');
            expect(forward.user).toContain(item.expect);
            expect(hash(ctx.system)).toBe(h0);
            // u9：把真实增量原文打出来（报告里的「更新了啥」表就这么采的）
            console.log(
                `DELTA ${item.name} | ${String(Buffer.byteLength(forward.user))}B | ${forward.user.replace(/\n/g, ' ⏎ ').slice(0, 400)}`,
            );
            ctx.commit();

            item.revert(env);
            clearWatchCache();
            const back = ctx.step();
            expect(back.user).not.toBe('');
            expect(hash(ctx.system)).toBe(h0);
            ctx.commit();
        });
    }

    it('构造期常量（diy / cwd / task.uri）不在增量里：换它们 = 换会话，system 本就该重建', () => {
        const env = fixture();
        const ctx = make(env);
        const opened = ctx.open();
        // 这三项在 system 里、且不会随任何 step 变化（diy = 进程身份、cwd = 构造参数、uri = spec.id）
        expect(opened.system).toContain('  diy:');
        expect(opened.system).toContain('  cwd:');
        expect(opened.system).toContain('task:t-1');
        // 它们也不该出现在任何增量里
        expect(ctx.step().user).toBe('');
    });
});
