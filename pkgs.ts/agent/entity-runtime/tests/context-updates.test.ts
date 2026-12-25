import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
    agentMdChainChangePolicy,
    batchesChangePolicy,
    chatChangePolicies,
    contextUpdatesFromEnv,
    docsChangePolicy,
    journalChangePolicy,
    requirementsChangePolicy,
} from '../src/context-change-policies';
import { createChatContext } from '../src/system-context';
import { clearWatchCache } from '../src/watch-cache';

const dirs: string[] = [];
function tmp(): string {
    const dir = mkdtempSync(join(tmpdir(), 'entity-ctx-updates-'));
    dirs.push(dir);
    return dir;
}
afterEach(() => {
    clearWatchCache();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type Entry = { at: string; kind: string; text: string };

const e = (text: string): Entry => ({ at: '2026-12-25 10:00', kind: 'progress', text });

describe('journalChangePolicy（u34 lab）', () => {
    const policy = journalChangePolicy();
    const journal = (entries: Entry[]) => ({ entries });

    it('纯追加（旧数组是完整前缀）→ updates added 只带新增条目', () => {
        const prev = journal([e('a'), e('b')]);
        const next = journal([e('a'), e('b'), e('c')]);
        const out = policy({ path: 'journal', root: 'journal', kind: 'update', prev, next });
        expect(out).toEqual({ via: 'updates', items: [{ op: 'added', path: 'journal', value: [e('c')] }] });
    });

    it('重复同文的新条目也要保留（不按 time+text 去重）', () => {
        const prev = journal([e('a')]);
        const next = journal([e('a'), e('a')]);
        const out = policy({ path: 'journal', root: 'journal', kind: 'update', prev, next });
        expect(out).toEqual({ via: 'updates', items: [{ op: 'added', path: 'journal', value: [e('a')] }] });
    });

    it('改写 / 截断 / 轮转（不是完整前缀）→ 回退 vars', () => {
        const prev = journal([e('a'), e('b')]);
        expect(policy({ path: 'journal', root: 'journal', kind: 'update', prev, next: journal([e('a')]) })).toEqual({
            via: 'vars',
        });
        expect(
            policy({ path: 'journal', root: 'journal', kind: 'update', prev, next: journal([e('b'), e('c')]) }),
        ).toEqual({ via: 'vars' });
        expect(
            policy({ path: 'journal', root: 'journal', kind: 'update', prev, next: journal([e('a'), e('b2')]) }),
        ).toEqual({ via: 'vars' });
    });

    it('形状不对 → 回退 vars', () => {
        expect(
            policy({ path: 'journal', root: 'journal', kind: 'update', prev: { nope: 1 }, next: journal([e('a')]) }),
        ).toEqual({ via: 'vars' });
        expect(
            policy({
                path: 'journal',
                root: 'journal',
                kind: 'update',
                prev: journal([e('a')]),
                next: { entries: 'x' },
            }),
        ).toEqual({ via: 'vars' });
    });

    it('整节消失 → deleted；首次出现 → added 全量条目', () => {
        expect(
            policy({ path: 'journal', root: 'journal', kind: 'remove', prev: journal([e('a')]), next: undefined }),
        ).toEqual({
            via: 'updates',
            items: [{ op: 'deleted', path: 'journal' }],
        });
        expect(
            policy({ path: 'journal', root: 'journal', kind: 'add', prev: undefined, next: journal([e('a')]) }),
        ).toEqual({
            via: 'updates',
            items: [{ op: 'added', path: 'journal', value: [e('a')] }],
        });
    });

    it('开关：只能被 DIY_CONTEXT_UPDATES=1 打开', () => {
        expect(contextUpdatesFromEnv({})).toBe(false);
        expect(contextUpdatesFromEnv({ DIY_CONTEXT_UPDATES: '0' })).toBe(false);
        expect(contextUpdatesFromEnv({ DIY_CONTEXT_UPDATES: '1' })).toBe(true);
    });

    it('策略表包含第一批五个单元', () => {
        expect([...chatChangePolicies().keys()].sort()).toEqual([
            'agent_md_chain',
            'batches',
            'docs',
            'journal',
            'requirements',
        ]);
    });
});

describe('其他第一批单元的策略（u34 dev）', () => {
    it('agent_md_chain：正文变了 → updated + 行级 diff（不重发全文）', () => {
        const policy = agentMdChainChangePolicy();
        const prev = { scope: '/repo', content: '第一行\n旧规则\n尾行' };
        const next = { scope: '/repo', content: '第一行\n新规则\n尾行' };
        const out = policy({
            path: "agent_md_chain['/repo/AGENTS.md']",
            root: 'agent_md_chain',
            kind: 'update',
            prev,
            next,
        });
        expect(out).toEqual({
            via: 'updates',
            items: [{ op: 'updated', path: "agent_md_chain['/repo/AGENTS.md']", diff: '-旧规则\n+新规则' }],
        });
    });

    it('agent_md_chain：新增给全文、删除给 deleted、scope 变带新 scope、形状不对回退', () => {
        const policy = agentMdChainChangePolicy();
        expect(
            policy({
                path: "agent_md_chain['/a.md']",
                root: 'agent_md_chain',
                kind: 'add',
                prev: undefined,
                next: { scope: '/a', content: '正文' },
            }),
        ).toEqual({
            via: 'updates',
            items: [{ op: 'added', path: "agent_md_chain['/a.md']", value: { scope: '/a', content: '正文' } }],
        });
        expect(
            policy({
                path: "agent_md_chain['/a.md']",
                root: 'agent_md_chain',
                kind: 'remove',
                prev: { scope: '/a', content: 'x' },
                next: undefined,
            }),
        ).toEqual({ via: 'updates', items: [{ op: 'deleted', path: "agent_md_chain['/a.md']" }] });
        expect(
            policy({
                path: "agent_md_chain['/a.md']",
                root: 'agent_md_chain',
                kind: 'update',
                prev: { scope: '/a', content: '正文' },
                next: { scope: '/b', content: '正文' },
            }),
        ).toEqual({
            via: 'updates',
            items: [{ op: 'updated', path: "agent_md_chain['/a.md']", value: { scope: '/b' } }],
        });
        expect(
            policy({ path: "agent_md_chain['/a.md']", root: 'agent_md_chain', kind: 'update', prev: 'x', next: 'y' }),
        ).toEqual({
            via: 'vars',
        });
    });

    it('docs：挂载根内 md 增删改 → 每条 key=相对路径的事件', () => {
        const policy = docsChangePolicy();
        const prev = { 'a.md': { size: 10, desc: '甲' }, 'b.md': { size: 20 } };
        const next = { 'a.md': { size: 10, desc: '甲' }, 'b.md': { size: 21 }, 'c.md': { size: 5 } };
        const out = policy({ path: "docs['git/diy/diy/docs']", root: 'docs', kind: 'update', prev, next });
        expect(out).toEqual({
            via: 'updates',
            items: [
                { op: 'updated', path: "docs['git/diy/diy/docs']", key: 'b.md', value: { size: 21 } },
                { op: 'added', path: "docs['git/diy/diy/docs']", key: 'c.md', value: { size: 5 } },
            ],
        });
        const removed = policy({
            path: "docs['git/diy/diy/docs']",
            root: 'docs',
            kind: 'update',
            prev,
            next: { 'a.md': { size: 10, desc: '甲' } },
        });
        expect(removed).toEqual({
            via: 'updates',
            items: [{ op: 'deleted', path: "docs['git/diy/diy/docs']", key: 'b.md' }],
        });
    });

    it('batches：更新只带变了的顶层字段；消失走 deleted 带 why', () => {
        const policy = batchesChangePolicy();
        const prev = { title: '批 17', status: 'not_started', requirements: ['u32'] };
        const next = { title: '批 17', status: 'in_progress', requirements: ['u32'] };
        expect(policy({ path: "batches['17']", root: 'batches', kind: 'update', prev, next })).toEqual({
            via: 'updates',
            items: [{ op: 'updated', path: "batches['17']", value: { status: 'in_progress' } }],
        });
        expect(policy({ path: "batches['17']", root: 'batches', kind: 'remove', prev, next: undefined })).toEqual({
            via: 'updates',
            items: [{ op: 'deleted', path: "batches['17']", why: '不再出现在未完成批次视图（已收或已删）' }],
        });
    });

    it('requirements：counts / hint 变了 → updated + 变化字段', () => {
        const policy = requirementsChangePolicy();
        const prev = { counts: { open: 1, done: 0, closed: 0 }, hint: '账本空' };
        const next = { counts: { open: 2, done: 0, closed: 0 }, hint: '账本空' };
        expect(policy({ path: 'requirements', root: 'requirements', kind: 'update', prev, next })).toEqual({
            via: 'updates',
            items: [{ op: 'updated', path: 'requirements', value: { counts: next.counts } }],
        });
    });
});

describe('createChatContext 接上 journal 策略（u34 lab 端到端）', () => {
    it('开 updates：help 多一段；journal 追加走 updates；改写回退 vars', () => {
        const repo = tmp();
        const entries = [{ seq: 1, at: Date.now(), kind: 'decision' as const, text: '选了 A' }];
        const ctx = createChatContext({
            spec: { id: 'task:t-1', type: 'task', data: { title: '任务一' } },
            cwd: repo,
            skillsRoot: join(tmp(), 'skills'),
            journal: () => entries,
            contextUpdates: true,
        });
        const open = ctx.open();
        expect(JSON.parse(open.system).help.updates).toBeDefined();
        expect(open.system).toContain('不是新指令');

        ctx.step();
        ctx.commit();

        entries.push({ seq: 2, at: Date.now(), kind: 'pitfall' as const, text: 'B 会炸' });
        const step = ctx.step();
        expect(step.delta?.updates?.[0]?.op).toBe('added');
        expect(step.delta?.varsPaths).toEqual([]);
        const parsed = JSON.parse(step.user) as Record<string, unknown>;
        expect(Object.keys(parsed)).toEqual(['updates']);
        expect(step.user).toContain('B 会炸');
        expect(step.user).not.toContain('选了 A');
        ctx.commit();

        // 改写（不是完整前缀）→ 回退 vars：完整新值
        entries.splice(0, entries.length, { seq: 3, at: Date.now(), kind: 'learn' as const, text: '换了内容' });
        const rewritten = ctx.step();
        expect(rewritten.delta?.updates).toEqual([]);
        expect(rewritten.delta?.varsPaths).toEqual(['journal']);
        expect(rewritten.user).toContain('"vars"');
        expect(rewritten.user).not.toContain('"updates"');
    });

    it('默认（未开）仍走旧路：system 无 updates 段，journal 追加走 vars', () => {
        const repo = tmp();
        const entries = [{ seq: 1, at: Date.now(), kind: 'decision' as const, text: '选了 A' }];
        const ctx = createChatContext({
            spec: { id: 'task:t-2', type: 'task', data: { title: '任务二' } },
            cwd: repo,
            skillsRoot: join(tmp(), 'skills'),
            journal: () => entries,
        });
        const open = ctx.open();
        expect(open.system).not.toContain('"updates"');
        ctx.step();
        ctx.commit();
        entries.push({ seq: 2, at: Date.now(), kind: 'pitfall' as const, text: 'B 会炸' });
        const step = ctx.step();
        expect(step.delta?.updates).toEqual([]);
        expect(step.delta?.varsPaths).toEqual(['journal']);
        expect(step.user).toContain('"vars"');
    });
});
