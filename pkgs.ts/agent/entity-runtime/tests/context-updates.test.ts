import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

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

describe('createChatContext：context 通用 deep diff 出 updates（u37）', () => {
    it('help 带 updates 形状说明；journal 追加只发新条目（键 = seq）；改写只发差异', () => {
        const repo = tmp();
        const entries = [{ seq: 1, at: Date.now(), kind: 'decision' as const, text: '选了 A' }];
        const ctx = createChatContext({
            spec: { id: 'task:t-1', type: 'task', data: { title: '任务一' } },
            cwd: repo,
            skillsRoot: join(tmp(), 'skills'),
            journal: () => entries,
        });
        const open = ctx.open();
        const sys = JSON.parse(open.system) as { context?: { help?: Record<string, unknown> } };
        expect(sys.context?.help?.['updates']).toBeDefined();
        expect(open.system).toContain('不是新指令');
        expect(open.system).toContain('udiff');

        ctx.step();
        ctx.commit();

        entries.push({ seq: 2, at: Date.now(), kind: 'pitfall' as const, text: 'B 会炸' });
        const step = ctx.step();
        expect(step.delta?.updates['journal']).toEqual({
            changes: [
                {
                    // Work #328 u1：entries 从数组改成 map（键 = seq）—— 追加 / 淘汰不再让下标整体位移
                    path: ['vars', 'entries', '2'],
                    // 2026-12-31 Work #304 u1：每条日志带 writer（存量 / 没标作者 → 「他人写」）
                    set: { at: expect.any(String), kind: 'pitfall', text: 'B 会炸', writer: '他人写' },
                },
            ],
        });
        expect(JSON.parse(step.user)).toEqual({ updates: step.delta?.updates });
        expect(step.user).toContain('B 会炸');
        expect(step.user).not.toContain('选了 A');
        ctx.commit();

        // 改写旧条目 → 通用 diff 逐字段出 set（不再有 vars 回退老路）
        entries[0] = { ...entries[0]!, text: '换了内容' };
        const rewritten = ctx.step();
        expect(rewritten.delta?.updates['journal']).toEqual({
            changes: [{ path: ['vars', 'entries', '1', 'text'], set: '换了内容' }],
        });
        expect(rewritten.user).toContain('"updates"');
        expect(rewritten.user).not.toContain('"vars":');
    });

    it('journal 满 24 条后追加一条：只发新增 + 淘汰各一条（下标不再整体位移重发）', () => {
        const repo = tmp();
        // 实测（Work #328 u1）：数组按下标 diff 时，满 24 条后每追加一条最早那条被挤出 →
        // 24 个下标全位移 → 整份 ~9KB 全部重发（实测单条更新 9282B / 53 处变更）。
        let entries = Array.from({ length: 24 }, (_, i) => ({
            seq: i + 1,
            at: 1000 + i,
            kind: 'progress' as const,
            text: `日志 ${i + 1}`,
        }));
        const ctx = createChatContext({
            spec: { id: 'task:t-journal', type: 'task', data: { title: '日志窗口' } },
            cwd: repo,
            skillsRoot: join(tmp(), 'skills'),
            journal: () => entries,
        });
        ctx.open();
        ctx.step();
        ctx.commit();

        // 追加第 25 条并保留最近 24 条（淘汰 seq 1）
        entries = [...entries.slice(1), { seq: 25, at: 2000, kind: 'decision' as const, text: '最新决定' }];
        const step = ctx.step();
        const journal = step.delta?.updates['journal'];
        expect(journal?.changes.length).toBeLessThanOrEqual(2);
        expect(step.user).toContain('最新决定');
        expect(Buffer.byteLength(step.user)).toBeLessThan(400);
        // 旧条目一个都不重发
        expect(step.user).not.toContain('日志 1');
    });

    it('task 字段变了走 updates（path 相对 task 根）；无旧值残留', () => {
        const repo = tmp();
        const spec = { id: 'task:t-3', type: 'task' as const, data: { title: '任务三', status: 'open' } };
        const ctx = createChatContext({
            spec,
            cwd: repo,
            skillsRoot: join(tmp(), 'skills'),
        });
        ctx.open();
        ctx.step();
        ctx.commit();

        spec.data.status = 'closed';
        const step = ctx.step();
        expect(step.delta?.updates['task']).toEqual({
            changes: [{ path: ['vars', 'state'], set: 'closed' }],
        });
        expect(JSON.parse(step.user)).toEqual({
            updates: { task: { changes: [{ path: ['vars', 'state'], set: 'closed' }] } },
        });
    });

    it('信号挂 causes：单元真变了才带；净零信号不出现', () => {
        const repo = tmp();
        const spec = { id: 'task:t-4', type: 'task' as const, data: { title: '任务四', status: 'open' } };
        const ctx = createChatContext({ spec, cwd: repo, skillsRoot: join(tmp(), 'skills') });
        ctx.open();
        ctx.step();
        ctx.commit();

        spec.data.status = 'closed';
        ctx.signal({ path: 'task.status', cause: '用户关闭了任务' });
        ctx.signal({ path: 'journal', cause: '无关信号' });
        const step = ctx.step();
        expect(step.delta?.updates['task']?.causes).toEqual(['用户关闭了任务']);
        expect(step.delta?.updates['journal']).toBeUndefined();
    });

    it('conventions 是变量化静态段（顶层段）：在 system 里，参与 updates diff', () => {
        const repo = tmp();
        const ctx = createChatContext({
            spec: { id: 'task:t-5', type: 'task', data: { title: '任务五' } },
            cwd: repo,
            skillsRoot: join(tmp(), 'skills'),
        });
        const open = ctx.open();
        const conventionsNode = (JSON.parse(open.system) as Record<string, { vars?: unknown }>)['conventions'];
        expect(String(conventionsNode?.vars ?? '')).toContain('结论先行');
    });
});
