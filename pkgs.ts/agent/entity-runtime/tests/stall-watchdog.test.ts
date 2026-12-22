// stall-watchdog.test.ts —— 上游停摆判定。
//
// 为什么值得单测：这个计时器决定「一轮会不会有个结局」。判错的两种方式都很难在集成测试里
// 复现（要一个真会挂住的网关）：**该掐不掐**（永远卡住，2026-11-23 实测事故）与
// **不该掐乱掐**（`job wait` / `ask` 这种合法长等待被误杀）。

import { describe, expect, it } from 'vitest';

import {
    DEFAULT_STALL,
    DEFAULT_UNBOUNDED_TOOLS,
    StallWatchdog,
    stallMessage,
    stallTimeoutsFromEnv,
    unboundedToolsFromEnv,
    type StallInfo,
} from '@diy-agent/agent';

/** 手动时钟：只测判据，不睡真时间（无需 fake timers，也不怕 --no-isolate 串味） */
function fakeClock() {
    let now = 0;
    let nextHandle = 0;
    const timers = new Map<number, { at: number; fn: () => void }>();
    return {
        now: () => now,
        setTimer: (fn: () => void, ms: number) => {
            const handle = ++nextHandle;
            timers.set(handle, { at: now + ms, fn });
            return handle;
        },
        clearTimer: (handle: unknown) => {
            timers.delete(handle as number);
        },
        /** 推进时间：到点的定时器按顺序触发 */
        advance(ms: number) {
            const target = now + ms;
            for (;;) {
                const due = [...timers.entries()]
                    .filter(([, timer]) => timer.at <= target)
                    .sort((a, b) => a[1].at - b[1].at);
                const first = due[0];
                if (first === undefined) break;
                timers.delete(first[0]);
                now = first[1].at;
                first[1].fn();
            }
            now = target;
        },
        live: () => timers.size,
    };
}

function watchdogOf(
    clock: ReturnType<typeof fakeClock>,
    overrides: Partial<{ firstMs: number; idleMs: number; toolMs: number; unboundedTools: Iterable<string> }> = {},
) {
    const stalls: StallInfo[] = [];
    const watchdog = new StallWatchdog({
        firstMs: 100,
        idleMs: 50,
        toolMs: 0,
        ...overrides,
        onStall: (info) => stalls.push(info),
        now: clock.now,
        setTimer: clock.setTimer,
        clearTimer: clock.clearTimer,
    });
    return { watchdog, stalls };
}

describe('首包超时', () => {
    it('一直没有数据 ⇒ 按 first 判停摆', async () => {
        const clock = fakeClock();
        const { watchdog, stalls } = watchdogOf(clock);
        watchdog.start();
        clock.advance(99);
        expect(stalls).toEqual([]);
        clock.advance(1);
        expect(stalls).toEqual([{ phase: 'first', waitedMs: 100 }]);
    });

    it('第一个数据块到了就转成“块间隔”计时（不再按 3 分钟算首包）', async () => {
        const clock = fakeClock();
        const { watchdog, stalls } = watchdogOf(clock);
        watchdog.start();
        clock.advance(90);
        watchdog.touch();
        clock.advance(49);
        expect(stalls).toEqual([]);
        clock.advance(1);
        expect(stalls).toEqual([{ phase: 'stream', waitedMs: 50 }]);
    });

    it('持续有数据就永不触发', async () => {
        const clock = fakeClock();
        const { watchdog, stalls } = watchdogOf(clock);
        watchdog.start();
        for (let i = 0; i < 100; i += 1) {
            clock.advance(20);
            watchdog.touch();
        }
        expect(stalls).toEqual([]);
    });
});

describe('每次模型调用重新等首包（beginFirst）', () => {
    it('已在流中（idleMs=50）时，beginFirst 把判据换回 firstMs=100', async () => {
        const clock = fakeClock();
        const { watchdog, stalls } = watchdogOf(clock, { firstMs: 100, idleMs: 50 });
        watchdog.start();
        watchdog.touch(); // 第 1 步已经吐过数据 → 流中判据

        // 第 2 步的请求开始：重新按「等首包」算
        watchdog.beginFirst();
        clock.advance(99);
        expect(stalls).toHaveLength(0); // 99ms 不杀（>idleMs 也不杀）
        clock.advance(1);
        // 超时判定带的是 first 时段（这个事实决定 session 敢不敢重试）
        expect(stalls[0]).toMatchObject({ phase: 'first', waitedMs: 100 });
    });
});

describe('工具执行期', () => {
    it('toolMs 给 0 = 这一段不设上限（豁免名单外的长等待也放行）', async () => {
        const clock = fakeClock();
        const { watchdog, stalls } = watchdogOf(clock);
        watchdog.start();
        watchdog.touch();
        watchdog.toolStart();
        clock.advance(10 * 60 * 1000);
        expect(stalls).toEqual([]);
        expect(clock.live()).toBe(0); // 也不留一个悬着的定时器
    });

    // ##560：缺省 toolMs 原本是 0（不设）⇒ 工具自己永不返回时整轮无结局（实测卡 15 分钟、
    // 无任何超时可察觉）。改成「缺省 30 分钟兑底 + 按名单豁免」。
    it('缺省有上限：名单内（`ask`）不计，名单外受 toolMs 兑底并报出工具名', async () => {
        const clock = fakeClock();
        const { watchdog, stalls } = watchdogOf(clock, { toolMs: 50 });
        watchdog.start();

        // 豁免名单里：`ask` 等用户多久都行（缺省名单就是它）
        watchdog.toolStart('ask');
        clock.advance(10 * 60 * 1000);
        expect(stalls).toEqual([]);
        expect(clock.live()).toBe(0);

        // 名单外：受 toolMs 约束，且报出是哪个工具卡住（模型才知道去改哪一步）
        const bounded = watchdogOf(clock, { toolMs: 50 });
        bounded.watchdog.start();
        bounded.watchdog.toolStart('bash');
        clock.advance(50);
        expect(bounded.stalls).toEqual([{ phase: 'tool', waitedMs: 50, toolName: 'bash' }]);
        expect(stallMessage({ phase: 'tool', waitedMs: 50, toolName: 'bash' })).toContain('bash');
    });

    it('显式给了 toolMs 就按它算', async () => {
        const clock = fakeClock();
        const { watchdog, stalls } = watchdogOf(clock, { toolMs: 30 });
        watchdog.start();
        watchdog.toolStart();
        clock.advance(30);
        expect(stalls).toEqual([{ phase: 'tool', waitedMs: 30 }]);
    });

    it('工具都收口 ⇒ 回到块间隔计时', async () => {
        const clock = fakeClock();
        const { watchdog, stalls } = watchdogOf(clock);
        watchdog.start();
        watchdog.toolStart('bash');
        watchdog.toolEnd('bash');
        clock.advance(50);
        expect(stalls).toEqual([{ phase: 'stream', waitedMs: 50 }]);
    });
});

// 2026-12-13 #93（turn-mxl0tmxo）：同一步并发两个工具（`job` 3ms 返回、`bash` 60005ms），
// 兄弟一返回就把 30 分钟的 tool 段换成 60 秒的块间线 ⇒ 还在跑的工具被当成「上游停摆」掐掉，
// 文案还写成「等模型回话时」。下面四条锁住修好后的判据。
describe('同一步并发多个工具', () => {
    it('兄弟返回时还有工具在跑 ⇒ 留在 tool 段，不被 idleMs 判死', async () => {
        const clock = fakeClock();
        const { watchdog, stalls } = watchdogOf(clock, { idleMs: 50, toolMs: 1000 });
        watchdog.start();
        watchdog.toolStart('job');
        watchdog.toolStart('bash');
        clock.advance(5);
        watchdog.toolEnd('job'); // 3ms 就返回的那个

        clock.advance(49); // 54ms：早已越过 idleMs=50，但 bash 还在跑
        expect(stalls).toEqual([]);

        clock.advance(951); // 1005ms：toolMs 到点，报出还在跑的那个
        expect(stalls).toEqual([{ phase: 'tool', waitedMs: 1000, toolName: 'bash' }]);
    });

    it('工具还在跑时 touch() 不降级（有数据来 ≠ 上游在等的就是它）', async () => {
        const clock = fakeClock();
        const { watchdog, stalls } = watchdogOf(clock, { idleMs: 50, toolMs: 50 });
        watchdog.start();
        watchdog.toolStart('bash');
        watchdog.touch();
        clock.advance(49);
        expect(stalls).toEqual([]);
        clock.advance(1);
        // 老行为：这里会是 { phase: 'stream', waitedMs: 50 }（把工具当成上游算了）
        expect(stalls).toEqual([{ phase: 'tool', waitedMs: 50, toolName: 'bash' }]);
    });

    it('全收口后的第一批数据回到块间线（下一条请求由 beginFirst 接）', async () => {
        const clock = fakeClock();
        const { watchdog, stalls } = watchdogOf(clock, { idleMs: 50, toolMs: 1000 });
        watchdog.start();
        watchdog.toolStart('bash');
        watchdog.toolEnd('bash');
        watchdog.touch();
        clock.advance(50);
        expect(stalls).toEqual([{ phase: 'stream', waitedMs: 50 }]);
    });

    it('工具结果晚于下一条请求到达：不把 300s 的等首包降成 60s 块间线', async () => {
        const clock = fakeClock();
        const { watchdog, stalls } = watchdogOf(clock, { firstMs: 100, idleMs: 50, toolMs: 1000 });
        watchdog.start();
        watchdog.toolStart('bash');
        watchdog.beginFirst(); // 下一条请求已经在路上（流是 Buffer 化的，SDK 可能跑在我们前面）
        watchdog.toolEnd('bash'); // 这时才读到上一步的工具结果
        clock.advance(90);
        expect(stalls).toEqual([]); // idleMs=50 已经过了，但请求在飞：这是「等首包」的地盘
        clock.advance(9);
        expect(stalls).toEqual([]);
        clock.advance(1);
        expect(stalls[0]).toMatchObject({ phase: 'first', waitedMs: 100 });
    });

    it('beginFirst 清掉残渣：上一步没收口的工具不再把这一段锁在 tool', async () => {
        const clock = fakeClock();
        const { watchdog, stalls } = watchdogOf(clock, { firstMs: 100, idleMs: 50, toolMs: 1000 });
        watchdog.start();
        watchdog.toolStart('bash'); // 没等到 toolEnd
        watchdog.beginFirst();
        clock.advance(99);
        expect(stalls).toEqual([]);
        clock.advance(1);
        expect(stalls[0]).toMatchObject({ phase: 'first', waitedMs: 100 });
    });

    it('有界 + 无界混跑：报有界的那个；只剩无界的 ⇒ 这一段不设上限', async () => {
        const clock = fakeClock();
        const { watchdog, stalls } = watchdogOf(clock, { idleMs: 50, toolMs: 50 });
        watchdog.start();
        watchdog.toolStart('ask'); // 豁免名单：等用户多久都行
        clock.advance(10 * 60 * 1000);
        expect(stalls).toEqual([]);

        watchdog.toolStart('bash');
        clock.advance(50);
        expect(stalls).toEqual([{ phase: 'tool', waitedMs: 50, toolName: 'bash' }]);

        watchdog.toolEnd('bash');
        clock.advance(10 * 60 * 1000); // ask 还在等：不报停摆
        expect(stalls).toHaveLength(1);
    });
});

describe('关掉与收尾', () => {
    it('时长 0 = 那一段不设上限', async () => {
        const clock = fakeClock();
        const { watchdog, stalls } = watchdogOf(clock, { firstMs: 0, idleMs: 0 });
        watchdog.start();
        clock.advance(10 * 60 * 1000);
        expect(stalls).toEqual([]);
    });

    it('stop 之后不再触发（下一轮不该被上一轮的定时器掐）', async () => {
        const clock = fakeClock();
        const { watchdog, stalls } = watchdogOf(clock);
        watchdog.start();
        watchdog.stop();
        clock.advance(1000);
        expect(stalls).toEqual([]);
        expect(clock.live()).toBe(0);
    });
});

describe('缺省值（改之前先看这里）', () => {
    // `toolMs` 是 ##560 的核心改动，但下面那些用例都**显式**传 toolMs（helper 的缺省就是 0），
    // 于是没人锁住「生产缺省到底是多少」—— 改回 0 也能全绿，而那正是卡 15 分钟的根因。
    it('toolMs 缺省 = 30 分钟，不是 0；ask 在豁免名单里', async () => {
        expect(DEFAULT_STALL.toolMs).toBe(1_800_000);
        expect(DEFAULT_STALL.toolMs).toBeGreaterThan(0); // 0 = 不设上限，就是原来的 bug
        expect([...DEFAULT_UNBOUNDED_TOOLS]).toContain('ask');
    });
});

describe('环境变量', () => {
    it('缺省值', async () => {
        expect(stallTimeoutsFromEnv({})).toEqual(DEFAULT_STALL);
    });

    it('能改，0 = 关掉，非法值退回缺省', async () => {
        expect(
            stallTimeoutsFromEnv({
                DIY2_LLM_STALL_FIRST_MS: '10',
                DIY2_LLM_STALL_IDLE_MS: '0',
                DIY2_LLM_STALL_TOOL_MS: 'oops',
            }),
        ).toEqual({ firstMs: 10, idleMs: 0, toolMs: DEFAULT_STALL.toolMs });
    });

    it('豁免名单：未设置 = 缺省名单；显式给空串 = 没有豁免', async () => {
        expect([...unboundedToolsFromEnv({})]).toEqual(['ask']);
        expect([...unboundedToolsFromEnv({ DIY2_LLM_STALL_TOOL_UNBOUNDED: '' })]).toEqual([]);
        expect([...unboundedToolsFromEnv({ DIY2_LLM_STALL_TOOL_UNBOUNDED: 'ask, job wait' })]).toEqual([
            'ask',
            'job wait',
        ]);
    });
});

describe('停滞文案', () => {
    it('说清是超时判定、不是用户操作', async () => {
        const text = stallMessage({ phase: 'stream', waitedMs: 120_000 });
        expect(text).toContain('上游停摆');
        expect(text).toContain('120s');
        expect(text).toContain('不是你的操作问题');
    });
});
