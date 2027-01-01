// timers.ts —— 定时唤醒（timer）：默认走「规则探针」，无变化不唤醒（Work #330 u5）。
//
// 背景（2027-01-01 复盘 + 用户 2026-12-31 拍板）：
//   · 现在 bot 的「定时器」是一条 `bash(background): sleep 1800 && echo "timer tick"` 后台作业 ——
//     到点 job-done 通知**每次都叫醒一整轮**（上下文 ~50K tokens）；等 gh 登录那 3h45 里 5 次
//     定时器喊醒全是空转（$ 白花 + 供应商请求次数也白耗）。
//   · 用户口径：**定时器默认走「规则探针」（查 RPC/DB，无变化不唤醒）**；TTL 心跳（缓存保活）
//     **先不做**，等 loop/flow 运转时再说，且要有区间控制（避免空转 + 供应商请求次数限制）。
//
// 本模块就是那个「专门的定时器」：
//   · 一条定时器 = { chatId, delayMs, everyMs?, label?, probe }；
//   · 到点先跑**规则探针**（`probe: 'room-changes'`，缺省）：查库算一个「房间没变」的指纹
//     （chat_entries 最大 seq / 待答提问数 / work_events 最大 seq / work_items 账本 / work 行 updated_at）。
//     指纹与上一条基线**一模一样** ⇒ **不唤醒**（只记 ticks），重复定时器继续等下一跳；
//     有变化 ⇒ 才往房间投一条系统消息叫醒 bot（并刷新基线 —— 防「自己的唤醒消息把指纹改了」自激）。
//   · 定时器自己**不调 LLM、不带历史**：探针是纯 DB 查询，0 token —— 真需要判断才在唤醒后由 bot 做。
//   · `probe: 'none'` 是显式退出探针（每条都唤醒，等于旧行为），留给「到点必须说话」的场景。
//   · 超时 / 定时这类上限**无隐式缺省**：`delayMs` 必填（正数），`everyMs` 不写 = 一次性。
//
// TTL 心跳（**不做，只留开关位**）：
//   `TimerSettings.ttlHeartbeat.enabled` 现在恒为 false，而且没有实现 —— 即使手动改成 true，
//   管理器也只是打一条 warn，不会发任何保活请求（见 `ttlHeartbeatNote`）。
//   以后要做：按 TTL×0.75 间隔、只对「等待中的房间」、子 agent 先不接，并且必须有区间上限。

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const TIMER_PROBE_KINDS = ['room-changes', 'none'] as const;
/** 规则探针种类：`room-changes` = 默认（查 DB 指纹，无变化不唤醒）；`none` = 每次到点都唤醒 */
export type TimerProbeKind = (typeof TIMER_PROBE_KINDS)[number];

/** 一条定时器（持久化在 `<home>/timers.json`） */
export interface TimerRecord {
    readonly id: string;
    readonly chatId: string;
    readonly label?: string;
    /** 重复周期（毫秒）；不写 = 一次性（到点探一次就结束） */
    readonly everyMs?: number;
    readonly probe: TimerProbeKind;
    /** 下一次到点时刻（epoch ms） */
    fireAt: number;
    /** 上一次「已唤醒 / 已建基线」时的房间指纹（JSON；`probe: 'none'` 没有这条） */
    lastFingerprint?: string;
    /** 已跑过多少次探针（含未唤醒的空转） */
    ticks: number;
    /** 唤醒过多少次 */
    wakes: number;
    readonly createdAt: number;
}

/**
 * TTL 心跳开关位（**先不做**，2026-12-31 用户裁）：
 * 等 loop/flow 运转时再做，且必须有区间控制（避免空转 + 供应商请求次数限制）。
 * 这里只留字段：`enabled: false` 是缺省；现在就算打开也没有实现（只 warn）。
 */
export interface TimerSettings {
    readonly ttlHeartbeat: { readonly enabled: boolean; readonly minIntervalMs?: number };
}

export interface TimersFile {
    readonly settings: TimerSettings;
    readonly timers: readonly TimerRecord[];
}

export function timersFileDefault(): TimersFile {
    return { settings: { ttlHeartbeat: { enabled: false } }, timers: [] };
}

/** 打开 TTL 心跳时给的提示（没有实现 —— 别以为开了就生效） */
export function ttlHeartbeatNote(settings: TimerSettings): string | undefined {
    if (!settings.ttlHeartbeat.enabled) return undefined;
    return 'TTL 心跳（缓存保活）尚未实现（2026-12-31 用户裁：先不做，等 loop/flow 运转时再做且要区间控制）；该开关当前无效果';
}

// ── 规则探针：房间指纹 ─────────────────────────────────────────────

export interface RoomFingerprint {
    /** 指纹（JSON 字符串；逐项相同 = 无变化） */
    readonly signature: string;
    /** 逐项（变化时用来说清「哪一项变了」） */
    readonly parts: Readonly<Record<string, string>>;
}

/** 指纹查询需要的最小 DB 口（store.db 满足；测试可传 node:sqlite / 假实现） */
export interface TimerDbLike {
    prepare(sql: string): { get(...params: unknown[]): unknown | Promise<unknown> };
}

async function scalarOf(db: TimerDbLike, sql: string, arg: string): Promise<number> {
    const row = (await db.prepare(sql).get(arg)) as Record<string, unknown> | undefined;
    const value = row?.['v'];
    const n = typeof value === 'number' ? value : Number(value ?? 0);
    return Number.isFinite(n) ? n : 0;
}

/** 指纹项的一个人话标签（唤醒文案里列出来） */
export const FINGERPRINT_PART_LABELS: Readonly<Record<string, string>> = {
    chat: '房间新条目',
    asks: '待答提问',
    workEvents: 'Work 事件',
    workItems: 'WorkItem 账本',
    work: 'Work 行',
};

/**
 * 「这个房间有没有变化」的**规则指纹**（纯 DB 查询，0 LLM 成本）：
 *   · chat —— `chat_entries` 该房间最大 seq（新消息 / 回执 / 作业结束通知 / 定时器唤醒条目都在里面）；
 *   · asks —— 待答提问数（答案 / 新提问在这里也能看见）；
 *   · workEvents / workItems / work —— Work 账本（事件 seq / 条目数与最大 updated_at / Work 行 updated_at）。
 *
 * 全部走已有索引（chat_entries_chat_seq / chat_asks_chat / work_events_work / work_items_work /
 * work_works 主键），单次毫秒级 —— 这就是「定时器不唤醒也能看变化」的代价。
 */
export async function roomFingerprintOf(db: TimerDbLike, chatId: string): Promise<RoomFingerprint> {
    const chat = await scalarOf(db, 'SELECT COALESCE(MAX(seq), 0) AS v FROM chat_entries WHERE chat_id = ?', chatId);
    const asks = await scalarOf(
        db,
        "SELECT COUNT(*) AS v FROM chat_asks WHERE chat_id = ? AND state = 'pending'",
        chatId,
    );
    const workEvents = await scalarOf(
        db,
        'SELECT COALESCE(MAX(seq), 0) AS v FROM work_events WHERE work_id = ?',
        chatId,
    );
    const itemRow = (await db
        .prepare('SELECT COUNT(*) AS n, COALESCE(MAX(updated_at), 0) AS m FROM work_items WHERE work_id = ?')
        .get(chatId)) as Record<string, unknown> | undefined;
    const work = await scalarOf(db, 'SELECT COALESCE(updated_at, 0) AS v FROM work_works WHERE id = ?', chatId);
    const parts: Record<string, string> = {
        chat: String(chat),
        asks: String(asks),
        workEvents: String(workEvents),
        workItems: `${String(itemRow?.['n'] ?? 0)}:${String(itemRow?.['m'] ?? 0)}`,
        work: String(work),
    };
    return { signature: JSON.stringify(parts), parts };
}

/** 与上一条基线比：返回变了的项（空数组 = 无变化） */
export function diffFingerprints(previous: string | undefined, next: RoomFingerprint): string[] {
    if (previous === undefined) return Object.keys(next.parts).sort();
    let before: Record<string, string> = {};
    try {
        const parsed: unknown = JSON.parse(previous);
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
            before = parsed as Record<string, string>;
        }
    } catch {
        // 基线坏了：当作全变（宁可多唤醒一次，不能永远盲）
        return Object.keys(next.parts).sort();
    }
    const changed: string[] = [];
    for (const key of new Set([...Object.keys(before), ...Object.keys(next.parts)])) {
        if (before[key] !== next.parts[key]) changed.push(key);
    }
    return changed.sort();
}

/** 变化项 → 人话短句（唤醒文案用） */
export function describeFingerprintChanges(changed: readonly string[]): string {
    return changed.map((key) => FINGERPRINT_PART_LABELS[key] ?? key).join('、');
}

// ── 定时器管理器 ────────────────────────────────────────────────────

export interface TimerWakeInfo {
    /** 变了的指纹项（`probe: 'none'` 时是 `['probe=none']`） */
    readonly changes: readonly string[];
    /** 这是第几次探针 tick（1 起） */
    readonly tick: number;
}

export interface TimerDeps {
    /** 算房间指纹（查库）；返回 undefined = 查不到（房间不存在 / 库瞬断）⇒ 保守**不唤醒** */
    fingerprintOf(chatId: string): Promise<RoomFingerprint | undefined> | RoomFingerprint | undefined;
    /** 唤醒：宿主往房间投系统消息叫醒 bot（失败自己记日志，不抛到定时器外） */
    wake(record: TimerRecord, info: TimerWakeInfo): Promise<void> | void;
    now?: () => number;
    setTimer?: (fn: () => void, ms: number) => unknown;
    clearTimer?: (handle: unknown) => void;
    load?: () => Promise<TimersFile> | TimersFile;
    save?: (file: TimersFile) => Promise<void> | void;
    log?: (level: 'info' | 'warn', text: string, data?: Record<string, unknown>) => void;
}

export interface TimerSetInput {
    chatId: string;
    /** 距第一次到点的毫秒（必填，正数） */
    delayMs: number;
    /** 重复周期（毫秒，正数）；不写 = 一次性 */
    everyMs?: number;
    label?: string;
    /** 缺省 `'room-changes'`（规则探针：无变化不唤醒） */
    probe?: TimerProbeKind;
}

export interface TimerManager {
    restore(): Promise<void>;
    set(input: TimerSetInput): Promise<TimerRecord>;
    list(filter?: { chatId?: string }): TimerRecord[];
    cancel(id: string): Promise<boolean>;
    getSettings(): TimerSettings;
    /** 当前挂着的定时器数（含重复中的） */
    size(): number;
    close(): void;
}

export function createTimerManager(deps: TimerDeps): TimerManager {
    const now = deps.now ?? (() => Date.now());
    const setTimer =
        deps.setTimer ??
        ((fn: () => void, ms: number): unknown => {
            const timer = setTimeout(fn, ms);
            (timer as { unref?: () => void }).unref?.();
            return timer;
        });
    const clearTimer =
        deps.clearTimer ?? ((handle: unknown): void => clearTimeout(handle as ReturnType<typeof setTimeout>));
    const log = deps.log ?? (() => {});
    const records = new Map<string, TimerRecord>();
    const handles = new Map<string, unknown>();
    let settings: TimerSettings = { ttlHeartbeat: { enabled: false } };
    let seq = 0;
    let closed = false;
    let saving: Promise<void> = Promise.resolve();

    const persist = (): Promise<void> => {
        if (deps.save === undefined) return Promise.resolve();
        // 串行写盘：多次 set / fire 同时改盘不会互相覆盖成半截
        const snapshot: TimersFile = { settings, timers: [...records.values()].map((item) => ({ ...item })) };
        saving = saving
            .then(() => deps.save?.(snapshot))
            .then(() => undefined)
            .catch((error: unknown) => {
                log('warn', '定时器写盘失败', { error: error instanceof Error ? error.message : String(error) });
            });
        return saving;
    };

    const schedule = (record: TimerRecord, delayMs: number): void => {
        if (closed) return;
        const previous = handles.get(record.id);
        if (previous !== undefined) {
            clearTimer(previous);
            handles.delete(record.id);
        }
        const handle = setTimer(
            () => {
                void fire(record.id);
            },
            Math.max(0, delayMs),
        );
        handles.set(record.id, handle);
    };

    const fire = async (id: string): Promise<void> => {
        const record = records.get(id);
        if (record === undefined || closed) return;
        handles.delete(id);
        record.ticks += 1;
        let wake = false;
        let changes: string[] = [];
        if (record.probe === 'room-changes') {
            let fp: RoomFingerprint | undefined;
            try {
                fp = await deps.fingerprintOf(record.chatId);
            } catch (error) {
                log('warn', '定时器规则探针查询失败（本次不唤醒，下跳再探）', {
                    id: record.id,
                    chatId: record.chatId,
                    error: error instanceof Error ? error.message : String(error),
                });
            }
            if (fp !== undefined) {
                changes = diffFingerprints(record.lastFingerprint, fp);
                wake = changes.length > 0;
            } else {
                log('warn', '定时器规则探针查不到房间指纹（本次不唤醒）', { id: record.id, chatId: record.chatId });
            }
        } else {
            wake = true;
            changes = ['probe=none'];
        }
        if (wake) {
            try {
                await deps.wake(record, { changes, tick: record.ticks });
                record.wakes += 1;
            } catch (error) {
                log('warn', '定时器唤醒投递失败', {
                    id: record.id,
                    chatId: record.chatId,
                    error: error instanceof Error ? error.message : String(error),
                });
            }
            if (record.probe === 'room-changes') {
                // 唤醒自己也会往房间落条目（say → chat_entries.seq 变）⇒ 以**唤醒之后**的指纹为新基线，
                // 否则下一跳会把「我自己刚说的话」当成新变化，形成自激唤醒。
                try {
                    const after = await deps.fingerprintOf(record.chatId);
                    if (after !== undefined) record.lastFingerprint = after.signature;
                } catch {
                    /* 取不到就沿用旧基线（下一跳可能多唤醒一次，可接受） */
                }
            }
        } else {
            log('info', '定时器到点：规则探针无变化，不唤醒（轻量空转）', {
                id: record.id,
                chatId: record.chatId,
                tick: record.ticks,
            });
        }
        // 探针期间可能被 cancel / close：状态以表里现值为准
        if (closed || records.get(id) !== record) return;
        if (record.everyMs !== undefined) {
            record.fireAt = now() + record.everyMs;
            schedule(record, record.everyMs);
        } else {
            records.delete(id);
        }
        await persist();
    };

    return {
        async restore(): Promise<void> {
            const file = (await deps.load?.()) ?? timersFileDefault();
            settings = file.settings ?? { ttlHeartbeat: { enabled: false } };
            const note = ttlHeartbeatNote(settings);
            if (note !== undefined) log('warn', note);
            for (const item of file.timers ?? []) {
                if (typeof item.id !== 'string' || item.id === '' || typeof item.chatId !== 'string') continue;
                const record: TimerRecord = {
                    ...item,
                    probe: item.probe === 'none' ? 'none' : 'room-changes',
                    ticks: Number.isFinite(item.ticks) ? item.ticks : 0,
                    wakes: Number.isFinite(item.wakes) ? item.wakes : 0,
                };
                records.set(record.id, record);
            }
            for (const record of records.values()) {
                schedule(record, record.fireAt - now());
            }
        },
        async set(input: TimerSetInput): Promise<TimerRecord> {
            const delayMs = Math.floor(input.delayMs);
            if (!Number.isFinite(delayMs) || delayMs <= 0) {
                throw new Error('定时器 delayMs 必须是正数（毫秒）', { cause: { code: 'timer/invalid-delay' } });
            }
            if (input.everyMs !== undefined && (!Number.isFinite(input.everyMs) || Math.floor(input.everyMs) <= 0)) {
                throw new Error('定时器 everyMs 必须是正数（毫秒）', { cause: { code: 'timer/invalid-interval' } });
            }
            const probe: TimerProbeKind = input.probe === 'none' ? 'none' : 'room-changes';
            let lastFingerprint: string | undefined;
            if (probe === 'room-changes') {
                const fp = await deps.fingerprintOf(input.chatId);
                if (fp === undefined) {
                    throw new Error(`定时器：找不到房间 ${input.chatId}（或指纹查询失败）`, {
                        cause: { code: 'timer/unknown-room' },
                    });
                }
                lastFingerprint = fp.signature;
            }
            const at = now();
            const id = `tm-${at.toString(36)}-${(++seq).toString(36)}`;
            const record: TimerRecord = {
                id,
                chatId: input.chatId,
                ...(input.label === undefined || input.label === '' ? {} : { label: input.label }),
                ...(input.everyMs === undefined ? {} : { everyMs: Math.floor(input.everyMs) }),
                probe,
                fireAt: at + delayMs,
                ...(lastFingerprint === undefined ? {} : { lastFingerprint }),
                ticks: 0,
                wakes: 0,
                createdAt: at,
            };
            records.set(id, record);
            schedule(record, delayMs);
            await persist();
            return { ...record };
        },
        list(filter?: { chatId?: string }): TimerRecord[] {
            const all = [...records.values()].filter(
                (item) => filter?.chatId === undefined || item.chatId === filter.chatId,
            );
            all.sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
            return all.map((item) => ({ ...item }));
        },
        async cancel(id: string): Promise<boolean> {
            const handle = handles.get(id);
            if (handle !== undefined) clearTimer(handle);
            handles.delete(id);
            const existed = records.delete(id);
            if (existed) await persist();
            return existed;
        },
        getSettings(): TimerSettings {
            return settings;
        },
        size(): number {
            return records.size;
        },
        close(): void {
            closed = true;
            for (const handle of handles.values()) clearTimer(handle);
            handles.clear();
            records.clear();
        },
    };
}

// ── 持久化：`<home>/timers.json` ──────────────────────────────────────

export async function readTimersFile(home: string): Promise<TimersFile> {
    const path = join(home, 'timers.json');
    try {
        const text = await readFile(path, 'utf8');
        const parsed: unknown = JSON.parse(text);
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return timersFileDefault();
        const raw = parsed as { settings?: unknown; timers?: unknown };
        const hb = (raw.settings as { ttlHeartbeat?: { enabled?: unknown; minIntervalMs?: unknown } } | undefined)
            ?.ttlHeartbeat;
        const settings: TimerSettings = {
            ttlHeartbeat: {
                enabled: hb?.enabled === true,
                ...(typeof hb?.minIntervalMs === 'number' && Number.isFinite(hb.minIntervalMs)
                    ? { minIntervalMs: hb.minIntervalMs }
                    : {}),
            },
        };
        const timers = Array.isArray(raw.timers) ? (raw.timers as TimerRecord[]) : [];
        return { settings, timers };
    } catch (error) {
        // 文件不存在 = 第一次用（正常）；坏的 JSON / 读不了 → 回缺省（另记一行 warn 由调用方）
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return timersFileDefault();
        throw error;
    }
}

export async function writeTimersFile(home: string, file: TimersFile): Promise<void> {
    await mkdir(home, { recursive: true });
    const path = join(home, 'timers.json');
    const tmp = `${path}.tmp-${String(process.pid)}`;
    await writeFile(tmp, `${JSON.stringify(file, null, 2)}\n`, 'utf8');
    await rename(tmp, path);
}
