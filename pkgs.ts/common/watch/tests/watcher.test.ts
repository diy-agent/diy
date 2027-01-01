// watcher.test.ts —— createWatcher：首见 / 去重 / 冷却 / 消解 / 手动 scanOnce / 错误隔离。
import { describe, expect, it } from 'vitest';

import { createWatcher, type Finding, type WatchRule } from '../src/index';

const NOW = 10_000_000;

function makeFinding(over: Partial<Finding> = {}): Finding {
    return {
        key: 'k1',
        kind: 'stuck',
        subject: 's1',
        severity: 'warn',
        text: '卡住了',
        ...over,
    };
}

/** 可控时钟 + 可变服务的规则（测试辅助） */
function setup(ruleFindings: { current: Finding[] }) {
    let now = NOW;
    const events: Array<{ type: 'finding' | 'resolved'; key: string; info: unknown }> = [];
    const watched = createWatcher<{ n: number }>({
        name: 'test',
        everyMs: 1000,
        now: () => now,
        readSnapshot: () => ({ n: 1 }),
        rules: [
            {
                kind: 'stuck',
                check: () => ruleFindings.current,
            },
        ],
        cooldownMs: 0,
        onFinding: (finding, info) => {
            events.push({ type: 'finding', key: finding.key, info });
        },
        onResolved: (finding, info) => {
            events.push({ type: 'resolved', key: finding.key, info });
        },
    });
    return {
        watched,
        events,
        advance(ms: number) {
            now += ms;
        },
    };
}

describe('createWatcher：seen 去重 + 消解', () => {
    it('首见通知一次；再扫同 key 不重复通知；消失后消解，再出现重新首见', async () => {
        const state = { current: [makeFinding()] };
        const { watched, events, advance } = setup(state);

        const first = await watched.scanOnce();
        expect(first.notified.map((f) => f.key)).toEqual(['k1']);
        expect(first.suppressed).toBe(0);

        advance(1000);
        const second = await watched.scanOnce();
        expect(second.notified).toEqual([]);
        expect(second.suppressed).toBe(1);
        expect(second.resolved).toEqual([]);

        // 消解
        state.current = [];
        advance(1000);
        const third = await watched.scanOnce();
        expect(third.resolved.map((f) => f.key)).toEqual(['k1']);
        expect(watched.status().tracked).toBe(0);

        // 再出现 = 新事
        state.current = [makeFinding()];
        advance(1000);
        const fourth = await watched.scanOnce();
        expect(fourth.notified.map((f) => f.key)).toEqual(['k1']);

        expect(events.map((e) => e.type)).toEqual(['finding', 'resolved', 'finding']);
        expect(events[0]?.info).toEqual({ firstSeen: true, sinceMs: 0, at: NOW });
        const resolved = events[1]?.info as { firstSeenAt: number; lastSeenAt: number; lastedMs: number };
        expect(resolved.lastedMs).toBe(1000);
    });

    it('同一轮两个规则吐同 key → 去重（只留先出现的一条）', async () => {
        const now = () => NOW;
        const watched = createWatcher<null>({
            name: 'test',
            everyMs: 1000,
            now,
            readSnapshot: () => null,
            rules: [
                { kind: 'a', check: () => [makeFinding({ text: '第一条' })] },
                { kind: 'b', check: () => [makeFinding({ text: '第二条' })] },
            ],
        });
        const result = await watched.scanOnce();
        expect(result.findings).toHaveLength(1);
        expect(result.findings[0]?.text).toBe('第一条');
        expect(result.suppressed).toBe(1);
    });
});

describe('createWatcher：冷却', () => {
    it('cooldownMs 内不重复；到期再提醒 firstSeen=false 带 sinceMs', async () => {
        let now = NOW;
        const notified: Array<{ firstSeen: boolean; sinceMs: number; at: number }> = [];
        const watched = createWatcher<null>({
            name: 'test',
            everyMs: 1000,
            now: () => now,
            readSnapshot: () => null,
            rules: [{ kind: 'stuck', check: () => [makeFinding()] }],
            cooldownMs: 500,
            onFinding: (_finding, info) => {
                notified.push(info);
            },
        });

        await watched.scanOnce(); // t0 首见
        now += 100;
        const cooled = await watched.scanOnce(); // 冷却中
        expect(cooled.notified).toEqual([]);
        expect(cooled.suppressed).toBe(1);

        now += 400; // 共 500ms → 冷却到期
        const again = await watched.scanOnce();
        expect(again.notified.map((f) => f.key)).toEqual(['k1']);
        expect(notified).toEqual([
            { firstSeen: true, sinceMs: 0, at: NOW },
            { firstSeen: false, sinceMs: 500, at: NOW + 500 },
        ]);
    });

    it('缺省 cooldownMs=0 = 不重发（只在首见通知）', async () => {
        let now = NOW;
        let calls = 0;
        const watched = createWatcher<null>({
            name: 'test',
            everyMs: 1000,
            now: () => now,
            readSnapshot: () => null,
            rules: [{ kind: 'stuck', check: () => [makeFinding()] }],
            onFinding: () => {
                calls += 1;
            },
        });
        await watched.scanOnce();
        now += 10_000;
        const result = await watched.scanOnce();
        expect(result.notified).toEqual([]);
        expect(calls).toBe(1);
    });
});

describe('createWatcher：手动 scanOnce 与错误隔离', () => {
    it('不给 start 也能 scanOnce；返回本轮 findings / 时刻', async () => {
        const watched = createWatcher<{ n: number }>({
            name: 'manual',
            everyMs: 1000,
            now: () => NOW,
            readSnapshot: () => ({ n: 1 }),
            rules: [
                {
                    kind: 'n-rule',
                    check: (snapshot, ctx) => {
                        expect(ctx.watcher).toBe('manual');
                        expect(ctx.now).toBe(NOW);
                        return snapshot.n > 0 ? [makeFinding({ key: 'n' })] : [];
                    },
                },
            ],
        });
        expect(watched.status().lastScanAt).toBeNull();
        const result = await watched.scanOnce();
        expect(result.watcher).toBe('manual');
        expect(result.at).toBe(NOW);
        expect(result.findings.map((f) => f.key)).toEqual(['n']);
        expect(watched.status().lastScanAt).toBe(NOW);
    });

    it('读快照抛错：记 errors 不抛，seen 保留不误消解；下一轮恢复', async () => {
        let fail = false;
        let now = NOW;
        const watched = createWatcher<null>({
            name: 'err',
            everyMs: 1000,
            now: () => now,
            readSnapshot: () => {
                if (fail) throw new Error('读盘失败');
                return null;
            },
            rules: [{ kind: 'stuck', check: () => [makeFinding()] }],
        });
        await watched.scanOnce();
        fail = true;
        now += 1000;
        const broken = await watched.scanOnce();
        expect(broken.errors).toEqual([{ phase: 'snapshot', message: '读盘失败' }]);
        expect(broken.resolved).toEqual([]);
        expect(watched.status().tracked).toBe(1);

        fail = false;
        now += 1000;
        const recovered = await watched.scanOnce();
        expect(recovered.errors).toEqual([]);
        expect(recovered.suppressed).toBe(1);
    });

    it('规则抛错只记 errors，其它规则照跑', async () => {
        const watched = createWatcher<null>({
            name: 'rule-err',
            everyMs: 1000,
            now: () => NOW,
            readSnapshot: () => null,
            rules: [
                {
                    kind: 'boom',
                    check: () => {
                        throw new Error('规则炸了');
                    },
                },
                { kind: 'stuck', check: () => [makeFinding()] },
            ],
        });
        const result = await watched.scanOnce();
        expect(result.errors).toEqual([{ phase: 'rule', message: 'boom: 规则炸了' }]);
        expect(result.findings.map((f) => f.key)).toEqual(['k1']);
    });
});

describe('createWatcher：start / stop 定时', () => {
    it('start 幂等并立刻扫一轮；stop 清定时器', async () => {
        const timers: Array<() => void> = [];
        let cleared = 0;
        let scanned = 0;
        const rule: WatchRule<null> = {
            kind: 'count',
            check: () => {
                scanned += 1;
                return [];
            },
        };
        const watched = createWatcher<null>({
            name: 'timer',
            everyMs: 5000,
            now: () => NOW,
            readSnapshot: () => null,
            rules: [rule],
            setTimer: (fn) => {
                timers.push(fn);
                return { unref() {} } as unknown as ReturnType<typeof setInterval>;
            },
            clearTimer: () => {
                cleared += 1;
            },
        });
        watched.start();
        watched.start(); // 幂等
        expect(timers).toHaveLength(1);
        await watched.scanOnce(); // 等启动扫描排队跑完
        expect(scanned).toBeGreaterThanOrEqual(1);
        watched.stop();
        expect(cleared).toBe(1);
        expect(watched.status().started).toBe(false);
    });
});
