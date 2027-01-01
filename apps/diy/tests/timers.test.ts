// timers.test.ts —— 定时唤醒（Work #330 u5）：默认规则探针（查 DB，无变化不唤醒）。
//
// 钉的契约：
//   · 缺省 probe = room-changes：指纹没变 ⇒ **不唤醒**（只记 tick）；变了 ⇒ 唤醒并刷新基线；
//   · 唤醒自己落条目（chat_entries.seq 变）不能把下一跳自激唤醒（以唤醒之后的指纹为基线）；
//   · probe = none 才每条都唤醒（旧行为）；
//   · 重复 / 一次性、cancel、list 过滤、持久化恢复；
//   · delayMs / everyMs 必填正数（无隐式缺省）；未知房间报 timer/unknown-room；
//   · TTL 心跳只留开关（默认 false；打开也没有实现 → warn 文案）。

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';

import {
    createTimerManager,
    describeFingerprintChanges,
    diffFingerprints,
    readTimersFile,
    roomFingerprintOf,
    timersFileDefault,
    ttlHeartbeatNote,
    writeTimersFile,
    type RoomFingerprint,
    type TimerDbLike,
    type TimerRecord,
    type TimersFile,
} from '../server/timers';

function fpOf(chat: number, extra?: Partial<Record<string, string>>): RoomFingerprint {
    const parts: Record<string, string> = {
        chat: String(chat),
        asks: '0',
        workEvents: '0',
        workItems: '0:0',
        work: '0',
        ...extra,
    };
    return { signature: JSON.stringify(parts), parts };
}

/** 手动调度器：不睡真时间，测试显式 fire() */
function fakeScheduler() {
    let now = 1_000_000;
    let nextHandle = 0;
    const handles = new Map<number, { fn: () => void; at: number; ms: number }>();
    /** 触发最早的一跳并等异步收尾（重复定时器会再挂下一跳—— 所以要按跳数调它） */
    const fireNext = async (): Promise<void> => {
        const entry = [...handles.entries()].sort((a, b) => a[1].at - b[1].at)[0];
        if (entry === undefined) return;
        const [handle, value] = entry;
        handles.delete(handle);
        now = Math.max(now, value.at);
        value.fn();
        // fire() 是 async 的：让出事件循环直到它跑完（probe / wake 都是 await）
        for (let i = 0; i < 3; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
    };
    /** 触发掉全部**一次性**定时器（有重复定时器时会无限，别用它测重复） */
    const fireAll = async (): Promise<void> => {
        while (handles.size > 0) await fireNext();
    };
    return {
        now: () => now,
        advance: (ms: number) => {
            now += ms;
        },
        setTimer: (fn: () => void, ms: number) => {
            const handle = ++nextHandle;
            handles.set(handle, { fn, at: now + ms, ms });
            return handle;
        },
        clearTimer: (handle: unknown) => {
            handles.delete(handle as number);
        },
        fireNext,
        fireAll,
        pending: () => handles.size,
    };
}

function setup() {
    const clock = fakeScheduler();
    const wakes: Array<{ record: TimerRecord; changes: readonly string[]; tick: number }> = [];
    const state = { fingerprint: fpOf(1) as RoomFingerprint | undefined, saved: [] as TimersFile[] };
    const manager = createTimerManager({
        fingerprintOf: () => state.fingerprint,
        wake: (record, info) => {
            wakes.push({ record, changes: info.changes, tick: info.tick });
            // 真实世界里 wake 会 actor.say → chat_entries.seq +1
            if (state.fingerprint !== undefined) {
                const chat = Number(state.fingerprint.parts['chat']) + 1;
                state.fingerprint = fpOf(chat);
            }
        },
        now: clock.now,
        setTimer: clock.setTimer,
        clearTimer: clock.clearTimer,
        save: (file) => {
            state.saved.push(file);
        },
        log: () => {},
    });
    return { clock, wakes, state, manager };
}

describe('定时器：规则探针（无变化不唤醒）', () => {
    it('① 缺省 probe=room-changes：设的时候就记下当前指纹作基线', async () => {
        const { clock, manager } = setup();
        const record = await manager.set({ chatId: 'c1', delayMs: 60_000 });
        expect(record.probe).toBe('room-changes');
        expect(record.lastFingerprint).toBe(fpOf(1).signature);
        expect(record.fireAt).toBe(clock.now() + 60_000);
        expect(clock.pending()).toBe(1);
        expect(manager.size()).toBe(1);
    });

    it('② 指纹没变 ⇒ 不唤醒（只记 tick）；一次性到点就结束', async () => {
        const { clock, wakes, manager } = setup();
        await manager.set({ chatId: 'c1', delayMs: 1000 });
        await clock.fireAll();
        expect(wakes).toHaveLength(0);
        expect(manager.list()).toHaveLength(0);
        expect(manager.size()).toBe(0);
    });

    it('③ 指纹变了 ⇒ 唤醒（变化项说清）；唤醒后以新指纹为基线，下一跳不重复唤醒', async () => {
        const { clock, wakes, state, manager } = setup();
        await manager.set({ chatId: 'c1', delayMs: 1000, everyMs: 5000 });
        // 房间里新条目（chat 指纹 1 → 7）
        state.fingerprint = fpOf(7);
        await clock.fireNext();
        expect(wakes).toHaveLength(1);
        expect(wakes[0]?.changes).toEqual(['chat']);
        expect(wakes[0]?.tick).toBe(1);
        // 第二跳：指纹没再变（基线已刷到 wake 之后的 fp(8)）⇒ 不再唤醒
        await clock.fireNext();
        expect(wakes).toHaveLength(1);
        const rec = manager.list({ chatId: 'c1' })[0];
        expect(rec?.ticks).toBe(2);
        expect(rec?.wakes).toBe(1);
    });

    it('④ 重复定时器：变了唤醒后刷新基线 ⇒ 下一跳（无新变化）不再唤醒', async () => {
        const { clock, wakes, state, manager } = setup();
        const rec = await manager.set({ chatId: 'c1', delayMs: 1000, everyMs: 5000 });
        state.fingerprint = fpOf(3);
        await clock.fireNext(); // 第 1 跳：变了 → 唤醒；基线刷到 wake 之后的 fp(4)
        await clock.fireNext(); // 第 2 跳（5s 后）：指纹仍是 fp(4) → 不再唤醒
        expect(wakes).toHaveLength(1);
        const now = manager.list({ chatId: 'c1' })[0];
        expect(now?.ticks).toBe(2); // 两跳都探了
        expect(now?.wakes).toBe(1);
        expect(now?.lastFingerprint).toBe(fpOf(4).signature);
        expect(rec.everyMs).toBe(5000);
    });

    it('⑤ probe=none：不管有没有变化，每条都唤醒（旧行为）', async () => {
        const { clock, wakes, manager } = setup();
        await manager.set({ chatId: 'c1', delayMs: 1000, probe: 'none' });
        await clock.fireAll();
        expect(wakes).toHaveLength(1);
        expect(wakes[0]?.changes).toEqual(['probe=none']);
    });

    it('⑥ 探针查不到房间（undefined）⇒ 不唤醒（保守），只记 warn', async () => {
        const { clock, wakes, state, manager } = setup();
        state.fingerprint = fpOf(1);
        const rec = await manager.set({ chatId: 'c1', delayMs: 1000, everyMs: 1000 });
        state.fingerprint = undefined;
        await clock.fireNext();
        await clock.fireNext();
        expect(wakes).toHaveLength(0);
        expect(manager.list()[0]?.ticks).toBe(2);
        await manager.cancel(rec.id);
    });

    it('⑦ cancel / list 过滤 / 非法参数 / 未知房间', async () => {
        const { manager, clock, state } = setup();
        const a = await manager.set({ chatId: 'c1', delayMs: 1000, everyMs: 1000 });
        await manager.set({ chatId: 'c2', delayMs: 1000 });
        expect(manager.list({ chatId: 'c1' }).map((r) => r.id)).toEqual([a.id]);
        expect(manager.list()).toHaveLength(2);
        expect(await manager.cancel(a.id)).toBe(true);
        expect(await manager.cancel(a.id)).toBe(false);
        expect(manager.list()).toHaveLength(1);

        await expect(manager.set({ chatId: 'c1', delayMs: 0 })).rejects.toMatchObject({
            cause: { code: 'timer/invalid-delay' },
        });
        await expect(manager.set({ chatId: 'c1', delayMs: 10, everyMs: 0 })).rejects.toMatchObject({
            cause: { code: 'timer/invalid-interval' },
        });
        state.fingerprint = undefined;
        await expect(manager.set({ chatId: 'nope', delayMs: 10 })).rejects.toMatchObject({
            cause: { code: 'timer/unknown-room' },
        });
        expect(clock.pending()).toBe(1); // 只剩 c2
    });
});

describe('定时器：持久化 / 恢复 / TTL 心跳开关', () => {
    it('⑧ 写盘 → 读回 → restore 重新挂跳（重复定时器）', async () => {
        const home = mkdtempSync(join(tmpdir(), 'diy-timers-'));
        try {
            const first = createTimerManager({
                fingerprintOf: () => fpOf(1),
                wake: () => {},
                now: () => 1000,
                load: () => readTimersFile(home),
                save: (file) => writeTimersFile(home, file),
                log: () => {},
            });
            const rec = await first.set({ chatId: 'c1', delayMs: 60_000, everyMs: 60_000, label: '看进度' });
            first.close();
            const file = await readTimersFile(home);
            expect(file.timers.map((t) => t.id)).toEqual([rec.id]);
            expect(file.settings.ttlHeartbeat.enabled).toBe(false);

            const clock = fakeScheduler();
            const wakes: string[] = [];
            const restored = createTimerManager({
                fingerprintOf: () => fpOf(2), // 指纹变了
                wake: (record) => {
                    wakes.push(record.id);
                },
                now: () => 1000,
                setTimer: clock.setTimer,
                clearTimer: clock.clearTimer,
                load: () => readTimersFile(home),
                save: (file) => writeTimersFile(home, file),
                log: () => {},
            });
            await restored.restore();
            expect(restored.list()).toHaveLength(1);
            expect(clock.pending()).toBe(1);
            await restored.restore(); // 幂等：重复 restore 覆盖记录 + schedule 清旧句柄，不会多挂一跳
            expect(clock.pending()).toBe(1);
            await clock.fireNext();
            expect(wakes).toEqual([rec.id]);
            restored.close();
        } finally {
            rmSync(home, { recursive: true, force: true });
        }
    });

    it('⑨ TTL 心跳：默认开关 false；打开也没有实现（只 warn 文案）', () => {
        const file = timersFileDefault();
        expect(file.settings.ttlHeartbeat.enabled).toBe(false);
        expect(ttlHeartbeatNote(file.settings)).toBeUndefined();
        const note = ttlHeartbeatNote({ ttlHeartbeat: { enabled: true, minIntervalMs: 60_000 } });
        expect(note).toContain('尚未实现');
    });
});

describe('规则探针：房间指纹（真 SQLite）', () => {
    function dbOf(): TimerDbLike {
        const db = new DatabaseSync(':memory:');
        db.exec(`
            CREATE TABLE chat_entries (seq INTEGER PRIMARY KEY AUTOINCREMENT, chat_id TEXT NOT NULL);
            CREATE TABLE chat_asks (ask_id TEXT PRIMARY KEY, chat_id TEXT NOT NULL, state TEXT NOT NULL);
            CREATE TABLE work_events (seq INTEGER PRIMARY KEY AUTOINCREMENT, work_id TEXT NOT NULL);
            CREATE TABLE work_items (work_id TEXT NOT NULL, id TEXT NOT NULL, updated_at INTEGER NOT NULL);
            CREATE TABLE work_works (id TEXT PRIMARY KEY, updated_at INTEGER);
        `);
        return db as unknown as TimerDbLike;
    }

    it('⑩ 新条目 / 待答提问 / Work 事件 / WorkItem 账本变化都能测出来', async () => {
        const db = dbOf();
        const raw = db as unknown as DatabaseSync;
        const before = await roomFingerprintOf(db, 'c1');
        expect(JSON.parse(before.signature)).toMatchObject({
            chat: '0',
            asks: '0',
            workEvents: '0',
            workItems: '0:0',
            work: '0',
        });

        raw.exec("INSERT INTO chat_entries (chat_id) VALUES ('c1'), ('c1'), ('other')");
        const afterChat = await roomFingerprintOf(db, 'c1');
        expect(diffFingerprints(before.signature, afterChat)).toEqual(['chat']);

        raw.exec("INSERT INTO chat_asks (ask_id, chat_id, state) VALUES ('a1', 'c1', 'pending')");
        const afterAsk = await roomFingerprintOf(db, 'c1');
        expect(diffFingerprints(afterChat.signature, afterAsk)).toEqual(['asks']);

        raw.exec("INSERT INTO work_items (work_id, id, updated_at) VALUES ('c1', 'u1', 100)");
        const afterItems = await roomFingerprintOf(db, 'c1');
        expect(diffFingerprints(afterAsk.signature, afterItems)).toEqual(['workItems']);

        raw.exec("INSERT INTO work_events (work_id) VALUES ('c1')");
        const afterEvents = await roomFingerprintOf(db, 'c1');
        expect(diffFingerprints(afterItems.signature, afterEvents)).toEqual(['workEvents']);

        raw.exec("INSERT INTO work_works (id, updated_at) VALUES ('c1', 42)");
        const afterWork = await roomFingerprintOf(db, 'c1');
        expect(diffFingerprints(afterEvents.signature, afterWork)).toEqual(['work']);

        // 变化项的人话标签
        expect(describeFingerprintChanges(['chat', 'workItems'])).toBe('房间新条目、WorkItem 账本');
    });

    it('⑪ 别的房间的变化不影响本房间指纹（串房 = 空转）', async () => {
        const db = dbOf();
        const raw = db as unknown as DatabaseSync;
        const before = await roomFingerprintOf(db, 'c1');
        raw.exec(
            "INSERT INTO chat_entries (chat_id) VALUES ('c2'); INSERT INTO chat_asks (ask_id, chat_id, state) VALUES ('a2', 'c2', 'pending');",
        );
        const after = await roomFingerprintOf(db, 'c1');
        expect(diffFingerprints(before.signature, after)).toEqual([]);
    });
});
