// drafts.ts —— 未提交输入的客户端缓冲（无 React 依赖，方便单测）。
//
// 真源在服务端（RPC `drafts.list / put / remove`，表 `chat_drafts`）；这里只做三件事：
//   1. 内存镜像 + 订阅（输入框、侧栏 ✎ 共用）
//   2. 600ms 防抖写入，切房间 / 页面隐藏时 flush
//   3. 提交成功才清（clearIfMatches），失败保留并退避重试
//
// 它不是 inbox：草稿在 say() 之前，发送动作才把它变成 InboxItem。
//
// owner 三级约定（详见 docs/drafts-design.md）：
//   · `<chatId>`                    房间内的输入（field：`composer` / `ask:<askId>`）
//   · `dlg:<kind>:<chatId>`         对话框（还没有实体 id 的合成作用域，见 dialogOwner）
//   · `page:<route>`                页面级长表单（设置页等，见 pageOwner）
// field 命名：`composer` / `ask:<askId>` / `form:<formId>`（见 formField / useDraftForm）。
//
// 入口不变量（2026-12-26 方案 B）：
//   · 等值写入不标脏（程序化回灌同一份值 = no-op）
//   · 没有本地草稿时写空值 = no-op（编辑器挂载时的空串同步不是用户输入）
//   · 卸载瞬间发不出去的写由薄 localStorage 兜底（未确认写，只做兜底不做第二真源，见 pendingStorage）

export type DraftStatus = 'idle' | 'loading' | 'saving' | 'saved' | 'error';

import * as React from 'react';

export interface DraftValue {
    text?: string;
    [key: string]: unknown;
}

interface StoredDraft {
    value: unknown;
    updatedAt: number;
}

interface OwnerState {
    entries: Map<string, StoredDraft>;
    /** 需要写回服务端的字段（entries 里没有 = 删除） */
    dirty: Set<string>;
    /**
     * 本地主动清空过的字段（墓碑）：在途 load 不得用服务端旧值把它们灌回来。
     *
     * 竞态（2026-11-28「发送后输入框偶尔没清空」）：打开房间发起 load，GET 在途时
     * 用户把草稿发出去 → clear() 删 entries + flush 成功后又从 dirty 删掉这个 field；
     * 此时 GET 才带着发送前的旧草稿返回，而 load 的防线只有 dirtyAtLoad / dirty 两个集合，
     * 两者都不含它了 → 旧值被 set 回 entries → emit → 输入框又冒出刚发的那条。
     * 墓碑补上这条防线：本地清空过的字段，这次 load 一律跳过服务端值。
     */
    clearedFields: Set<string>;
    loaded: boolean;
    loading: boolean;
    loadPromise?: Promise<void>;
    loadAttempt: number;
    loadTimer?: ReturnType<typeof setTimeout>;
    timer?: ReturnType<typeof setTimeout>;
    retryTimer?: ReturnType<typeof setTimeout>;
    retryAttempt: number;
    writing: boolean;
    flushAgain: boolean;
    error?: string;
}

/** localStorage 的最小形状（便于单测注入假实现） */
export interface DraftPendingStorage {
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
    removeItem(key: string): void;
}

/** 未确认写的本地兜底键（整个 store 一份 JSON；成功后立即清，不做第二真源） */
export const DRAFT_PENDING_KEY = 'diy2:drafts:pending';

export interface DraftStoreOptions {
    /** API 前缀，默认 '/api' */
    base?: string;
    /** 兼容旧参数：已不使用（草稿改走 RPC） */
    fetchImpl?: typeof fetch;
    /** 输入停顿多久后写服务端 */
    debounceMs?: number;
    /** 写失败重试基数（1s / 2s / 4s… 封顶 retryMaxMs） */
    retryBaseMs?: number;
    retryMaxMs?: number;
    /** 未确认写的兜底存储（缺省 = 浏览器 localStorage；传 null 关掉） */
    pendingStorage?: DraftPendingStorage | null;
}

/** 一条未确认写：put = 待写值，delete = 待删（clear） */
type PendingRecord = { op: 'put'; value: unknown; at: number } | { op: 'delete'; at: number };

/**
 * 提问卡草稿的字段前缀（`ask:<askId>`，见 `askDraftOf`）。
 *
 * 它跟发言框草稿同一张表、同一套同步，但**不算侧栏 ✎**：那张卡本来就在时间线上摆着，
 * 「有没有半填」不值得在行上再点一个点 —— 行上的 ? 说的是「有提问等你答」（见 docs §8）。
 */
export const ASK_FIELD_PREFIX = 'ask:';

function isAskField(field: string): boolean {
    return field.startsWith(ASK_FIELD_PREFIX);
}

export interface DraftSeed {
    id: string;
    hasDraft?: boolean;
}

/** 一条草稿里是否还有"值得恢复"的内容：空串 / 空数组 / 全空对象都不算 */
export function hasDraftContent(value: unknown): boolean {
    if (value === null || value === undefined) return false;
    if (typeof value === 'string') return value.trim() !== '';
    if (typeof value === 'number' || typeof value === 'boolean') return true;
    if (Array.isArray(value)) return value.some((item) => hasDraftContent(item));
    if (typeof value === 'object')
        return Object.values(value as Record<string, unknown>).some((item) => hasDraftContent(item));
    return false;
}

/** 按值比较用的稳定序列化：键顺序无关，数组保序 */
function stableKey(value: unknown): string {
    if (value === undefined) return 'undefined';
    if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'undefined';
    if (Array.isArray(value)) return `[${value.map(stableKey).join(',')}]`;
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableKey(item)}`).join(',')}}`;
}

/**
 * 有 owner 才谈得上落盘。空串是"这个调用点没有房间上下文"，
 * 这种输入只留在内存里，别去请求 /chats//drafts。
 */
function persistable(owner: string): boolean {
    return owner.trim() !== '';
}

/** `dlg:` 是保留前缀：这种 owner 是 synthetic scope，不属于任何房间 */
const DIALOG_OWNER_PREFIX = 'dlg:';

/**
 * 对话框草稿的 owner：还没有实体 id，但要挂在某个房间后面（删房间时一起清）。
 * 例：`dialogOwner('create-task', projectId)` → `dlg:create-task:proj:diy`。
 */
export function dialogOwner(kind: string, chatId: string): string {
    return `${DIALOG_OWNER_PREFIX}${kind}:${chatId}`;
}

/** `page:` 是保留前缀：页面级长表单（设置页等），不挂任何房间 */
const PAGE_OWNER_PREFIX = 'page:';

/**
 * 页面级长表单的 owner：`pageOwner('models')` → `page:models`。
 * 服务端只按 `dlg:` 前缀做 7 天 TTL；`page:` 靠页面自己「提交成功清」。
 */
export function pageOwner(routeKey: string): string {
    return `${PAGE_OWNER_PREFIX}${routeKey}`;
}

/** 表单字段前缀：一个 owner 下可以有多个表单，用 `form:<formId>` 区分 */
export const FORM_FIELD_PREFIX = 'form:';

export function formField(formId: string): string {
    return `${FORM_FIELD_PREFIX}${formId}`;
}

/** 草稿通道（RPC）：由 store 在创建客户端后注入 —— 草稿不该自己再开一条连接 */
export interface DraftsTransport {
    list(owner: string): Promise<{ drafts?: Array<{ field: string; value: unknown; updatedAt: number }> }>;
    put(owner: string, field: string, value: unknown): Promise<{ updatedAt: number }>;
    remove(owner: string, field: string): Promise<unknown>;
}

function messageOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

export class DraftStore {
    private readonly owners = new Map<string, OwnerState>();
    /** owner 是否有草稿（侧栏 ✎）；服务端列表返回的种子 + 本端输入共同维护 */
    private readonly flags = new Map<string, boolean>();
    /** 本端改过的 owner：服务端快照不覆盖，避免"刚打的字被旧列表抹掉" */
    private readonly touched = new Set<string>();
    private readonly listeners = new Set<() => void>();
    /** RPC 通道：store 创建客户端后调 configure() 注入 */
    private transport: DraftsTransport | undefined;
    private readonly debounceMs: number;
    private readonly retryBaseMs: number;
    private readonly retryMaxMs: number;
    /** 未确认写（owner → field → 记录）；同步 localStorage 兜底，不随进程重启丢 */
    private readonly pending = new Map<string, Map<string, PendingRecord>>();
    private readonly pendingStorage: DraftPendingStorage | null;

    constructor(options: DraftStoreOptions = {}) {
        this.debounceMs = options.debounceMs ?? 600;
        this.retryBaseMs = options.retryBaseMs ?? 1_000;
        this.retryMaxMs = options.retryMaxMs ?? 30_000;
        this.pendingStorage =
            options.pendingStorage !== undefined ? options.pendingStorage : browserLocalStorage();
        this.hydratePending();
    }

    /**
     * 把上次页面没发出去的未确认写合并回来（刷新 / 关页那一瞬的兜底）。
     * 合并后照常进 dirty：下次 ensure 不会被服务端旧值盖掉，并且立刻安排一次 flush。
     */
    private hydratePending(): void {
        const storage = this.pendingStorage;
        if (storage === null) return;
        let raw: string | null;
        try {
            raw = storage.getItem(DRAFT_PENDING_KEY);
        } catch {
            return;
        }
        if (raw === null || raw === '') return;
        let parsed: Record<string, Record<string, PendingRecord>>;
        try {
            parsed = JSON.parse(raw) as Record<string, Record<string, PendingRecord>>;
        } catch {
            return; // 坏数据不阻断启动
        }
        if (parsed === null || typeof parsed !== 'object') return;
        for (const [owner, fields] of Object.entries(parsed)) {
            if (!persistable(owner) || fields === null || typeof fields !== 'object') continue;
            const ownerPending = new Map<string, PendingRecord>();
            const state = this.stateOf(owner);
            for (const [field, record] of Object.entries(fields)) {
                if (record === null || typeof record !== 'object') continue;
                ownerPending.set(field, record);
                if (record.op === 'put') {
                    state.entries.set(field, { value: record.value, updatedAt: record.at });
                    state.dirty.add(field);
                } else {
                    state.entries.delete(field);
                    state.clearedFields.add(field);
                    state.dirty.add(field);
                }
                this.touched.add(owner);
            }
            if (ownerPending.size === 0) continue;
            this.pending.set(owner, ownerPending);
            this.refreshFlag(owner);
            this.scheduleFlush(owner);
        }
    }

    private persistPending(): void {
        const storage = this.pendingStorage;
        if (storage === null) return;
        if (this.pending.size === 0) {
            try {
                storage.removeItem(DRAFT_PENDING_KEY);
            } catch {
                /* 隐私模式等：兜底写不进去不该让输入崩 */
            }
            return;
        }
        const out: Record<string, Record<string, PendingRecord>> = {};
        for (const [owner, fields] of this.pending) {
            out[owner] = Object.fromEntries(fields);
        }
        try {
            storage.setItem(DRAFT_PENDING_KEY, JSON.stringify(out));
        } catch {
            /* 配额满等：忽略，服务端写入照常 */
        }
    }

    private recordPending(owner: string, field: string, record: PendingRecord): void {
        let fields = this.pending.get(owner);
        if (fields === undefined) {
            fields = new Map();
            this.pending.set(owner, fields);
        }
        fields.set(field, record);
        this.persistPending();
    }

    private clearPendingField(owner: string, field: string): void {
        const fields = this.pending.get(owner);
        if (fields === undefined) return;
        fields.delete(field);
        if (fields.size === 0) this.pending.delete(owner);
        this.persistPending();
    }

    subscribe = (listener: () => void): (() => void) => {
        this.listeners.add(listener);
        return () => {
            this.listeners.delete(listener);
        };
    };

    private emit(): void {
        for (const listener of this.listeners) listener();
    }

    /** store 在创建 RPC 客户端后调用；之后所有草稿读写都走它 */
    configure(transport: DraftsTransport): void {
        this.transport = transport;
    }

    private stateOf(owner: string): OwnerState {
        let state = this.owners.get(owner);
        if (state === undefined) {
            state = {
                entries: new Map(),
                dirty: new Set(),
                clearedFields: new Set(),
                loaded: false,
                loading: false,
                loadAttempt: 0,
                retryAttempt: 0,
                writing: false,
                flushAgain: false,
            };
            this.owners.set(owner, state);
        }
        return state;
    }

    /** 首次使用某个容器：把它的全部草稿一次拉回来（composer 与 ask 共用） */
    ensure(owner: string): Promise<void> {
        const state = this.stateOf(owner);
        if (state.loaded) return Promise.resolve();
        if (!persistable(owner) || this.transport === undefined) {
            // 不知道房间 / 还没 configure（RPC 客户端未注入）：不问服务端；本端照常存内存
            state.loaded = true;
            return Promise.resolve();
        }
        if (state.loadPromise !== undefined) return state.loadPromise;
        if (state.loadTimer !== undefined) {
            clearTimeout(state.loadTimer);
            state.loadTimer = undefined;
        }
        state.loading = true;
        state.loadPromise = this.load(owner, state).finally(() => {
            state.loading = false;
            state.loadPromise = undefined;
        });
        return state.loadPromise;
    }

    private async load(owner: string, state: OwnerState): Promise<void> {
        // 这次 GET 发出时已经在本地改过（或清空）的字段，不允许被服务端旧值盖回来
        const dirtyAtLoad = new Set(state.dirty);
        try {
            const data = await this.requireTransport().list(owner);
            for (const draft of data.drafts ?? []) {
                // 本地正在编辑 / 改过且更新的，不被服务端旧值覆盖
                if (dirtyAtLoad.has(draft.field) || state.dirty.has(draft.field)) continue;
                // 本地主动清空过的（含这次 GET 在途期间清空的）：服务端这份是删前旧值，跳过。
                if (state.clearedFields.has(draft.field)) continue;
                const local = state.entries.get(draft.field);
                if (local !== undefined && local.updatedAt > draft.updatedAt) continue;
                state.entries.set(draft.field, { value: draft.value, updatedAt: draft.updatedAt });
            }
            // 这次 load 已经消化完墓碑；之后本地重新输入会走 setValue 正常落盘。
            state.clearedFields.clear();
            state.loaded = true;
            state.error = undefined;
            state.loadAttempt = 0;
            this.refreshFlag(owner);
            this.emit();
        } catch (error) {
            state.error = messageOf(error);
            state.loadAttempt += 1;
            this.emit();
            this.scheduleLoadRetry(owner);
        }
    }

    private scheduleLoadRetry(owner: string): void {
        const state = this.stateOf(owner);
        if (state.loadTimer !== undefined) return;
        const delay = Math.min(
            this.retryMaxMs,
            this.retryBaseMs * 2 ** Math.min(Math.max(0, state.loadAttempt - 1), 5),
        );
        state.loadTimer = setTimeout(() => {
            state.loadTimer = undefined;
            if (!state.loaded) void this.ensure(owner);
        }, delay);
    }

    /** 首次打开时用 /chats 的 hasDraft 给侧栏一个初始值（本端改过的 owner 不被覆盖） */
    seed(chats: readonly DraftSeed[]): void {
        for (const chat of chats) {
            if (this.touched.has(chat.id)) continue;
            this.flags.set(chat.id, chat.hasDraft === true);
        }
        this.emit();
    }

    valueOf(owner: string, field: string): unknown {
        return this.owners.get(owner)?.entries.get(field)?.value;
    }

    textOf(owner: string, field: string): string {
        const value = this.valueOf(owner, field);
        if (typeof value === 'object' && value !== null) {
            const text = (value as Record<string, unknown>)['text'];
            if (typeof text === 'string') return text;
        }
        return '';
    }

    loadedOf(owner: string): boolean {
        return this.owners.get(owner)?.loaded === true;
    }

    statusOf(owner: string): DraftStatus {
        const state = this.owners.get(owner);
        if (state === undefined) return 'idle';
        if (state.error !== undefined) return 'error';
        if (state.writing || state.dirty.size > 0) return 'saving';
        if (state.loading) return 'loading';
        if (state.loaded) return 'saved';
        return 'idle';
    }

    errorOf(owner: string): string | undefined {
        return this.owners.get(owner)?.error;
    }

    /** 侧栏 ✎ 用：这个容器有没有未提交的**输入类**草稿（含种子值，不必打开过房间） */
    hasDraft(owner: string): boolean {
        if (this.flags.get(owner) === true) return true;
        const state = this.owners.get(owner);
        if (state === undefined) return false;
        for (const [field, entry] of state.entries) {
            if (isAskField(field)) continue;
            if (hasDraftContent(entry.value)) return true;
        }
        return false;
    }

    /**
     * 写一个字段。**入口不变量**：
     *   · 和当前镜像等值 → no-op（程序化回灌同一份文字不标脏、不反复 PUT）
     *   · 没有本地草稿时写空内容 → no-op（编辑器挂载时的空串同步不是用户输入，别把服务端草稿删掉）
     * 两条都是 2026-12-26「刷新页面输入就没了」的根因防线（见 docs/drafts-design.md）。
     */
    setValue(owner: string, field: string, value: unknown): void {
        const state = this.stateOf(owner);
        const current = state.entries.get(field);
        if (current !== undefined) {
            if (stableKey(current.value) === stableKey(value)) return;
        } else if (!hasDraftContent(value)) {
            return;
        }
        const now = Date.now();
        state.entries.set(field, { value, updatedAt: now });
        state.dirty.add(field);
        this.touched.add(owner);
        this.refreshFlag(owner);
        // 同步落本地兜底：卸载瞬间 WS 发不出去也不丢（成功写回后清掉）
        this.recordPending(owner, field, { op: 'put', value, at: now });
        this.scheduleFlush(owner);
        this.emit();
        // 首次打开时可能还没拉完：dirty 会让加载结果跳过这个字段
        void this.ensure(owner);
    }

    setText(owner: string, field: string, text: string): void {
        this.setValue(owner, field, { text });
    }

    clear(owner: string, field: string): void {
        const state = this.stateOf(owner);
        state.entries.delete(field);
        state.dirty.add(field);
        state.clearedFields.add(field);
        this.touched.add(owner);
        this.refreshFlag(owner);
        this.recordPending(owner, field, { op: 'delete', at: Date.now() });
        this.emit();
        // 清空是"立即生效"的：不等防抖，避免切走时又把它写回来
        void this.flush(owner);
    }

    /**
     * 提交成功后只清「还是我发出去那版」的草稿，别把运行期新输入的字清掉。
     *
     * **比较要 trim**：调用方传进来的是 `draft.text.trim()`（发送用的就是 trim 后的正文），
     * 而这里存的是用户原样打的字 —— 结尾多一个空格或换行时两边就不相等，草稿于是**没被清掉**
     * （用户 2026-11-27 报的「发送完内容还留在输入框，有时候又正常」：就是这一条）。
     * 反向不会误清：用户真又打了字的话，trim 之后仍然不等于发出去那版。
     */
    clearIfMatches(owner: string, field: string, expected: string): void {
        const current = this.textOf(owner, field);
        if (current === expected || current.trim() === expected) this.clear(owner, field);
    }

    /** 按值清空（提问卡用）：草稿是对象，提交那版 = 当前这版才清 */
    clearIfValueMatches(owner: string, field: string, expected: unknown): void {
        const current = this.valueOf(owner, field);
        if (current === undefined) return;
        if (stableKey(current) === stableKey(expected)) this.clear(owner, field);
    }

    private refreshFlag(owner: string): void {
        const state = this.owners.get(owner);
        if (state === undefined) return;
        let any = false;
        for (const [field, entry] of state.entries) {
            if (isAskField(field)) continue;
            if (hasDraftContent(entry.value)) {
                any = true;
                break;
            }
        }
        this.flags.set(owner, any);
    }

    private scheduleFlush(owner: string): void {
        const state = this.stateOf(owner);
        if (state.timer !== undefined) clearTimeout(state.timer);
        state.timer = setTimeout(() => {
            state.timer = undefined;
            void this.flush(owner);
        }, this.debounceMs);
    }

    private scheduleRetry(owner: string): void {
        const state = this.stateOf(owner);
        if (state.retryTimer !== undefined) return;
        const delay = Math.min(
            this.retryMaxMs,
            this.retryBaseMs * 2 ** Math.min(Math.max(0, state.retryAttempt - 1), 5),
        );
        state.retryTimer = setTimeout(() => {
            state.retryTimer = undefined;
            void this.flush(owner);
        }, delay);
    }

    /**
     * 立即写（切房间 / 卸载 / pagehide 时调）；不传 owner = 全部。
     *
     * 旧签名有个 `keepalive` 参数，但它被丢掉了（草稿走 WebSocket RPC，没有 HTTP keepalive 可用）。
     * 现在的兜底在 setValue / clear 里同步写 localStorage（pending），flush 失败也不会丢，
     * 所以这里不再收那个假参数；pagehide 仍尽力发一次，发不出去的由下次启动合并补写。
     */
    flush(owner?: string): Promise<void> {
        const owners = owner === undefined ? [...this.owners.keys()] : [owner];
        return Promise.all(owners.map((id) => this.flushOwner(id))).then(() => undefined);
    }

    private async flushOwner(owner: string): Promise<void> {
        const state = this.owners.get(owner);
        if (state === undefined) return;
        if (state.timer !== undefined) {
            clearTimeout(state.timer);
            state.timer = undefined;
        }
        if (state.writing) {
            state.flushAgain = true;
            return;
        }
        const fields = [...state.dirty];
        if (fields.length === 0) return;
        if (!persistable(owner)) {
            state.dirty.clear();
            this.emit();
            return;
        }
        // 通道还没注入（单测里只挂组件、没接线）：保留 dirty（+ pending 兜底），等 configure 后再说
        if (this.transport === undefined) return;

        state.writing = true;
        try {
            for (const field of fields) {
                const entry = state.entries.get(field);
                const value = entry?.value;
                const serialized = JSON.stringify(value);
                const hasContent = entry !== undefined && hasDraftContent(value);
                try {
                    if (hasContent) await this.requireTransport().put(owner, field, value);
                    else await this.requireTransport().remove(owner, field);
                    // 写入期间用户又改了同一字段：保留 dirty，下一轮再写
                    const current = state.entries.get(field);
                    if (current === undefined || JSON.stringify(current.value) === serialized) {
                        state.dirty.delete(field);
                        if (!hasContent) state.entries.delete(field);
                        this.clearPendingFieldFor(owner, field, hasContent ? serialized : undefined);
                    }
                    state.error = undefined;
                    state.retryAttempt = 0;
                    if (state.retryTimer !== undefined) {
                        clearTimeout(state.retryTimer);
                        state.retryTimer = undefined;
                    }
                } catch (error) {
                    state.error = messageOf(error);
                    state.retryAttempt += 1;
                    this.emit();
                    this.scheduleRetry(owner);
                    return;
                }
            }
        } finally {
            state.writing = false;
            this.refreshFlag(owner);
            this.emit();
            if (state.flushAgain) {
                state.flushAgain = false;
                void this.flushOwner(owner);
            }
        }
    }

    /** 写回成功才清兜底记录；写入期间又改了（记录已更新）就留着 */
    private clearPendingFieldFor(owner: string, field: string, sentPut: string | undefined): void {
        const record = this.pending.get(owner)?.get(field);
        if (record === undefined) return;
        if (sentPut === undefined) {
            // remove 写成功：pending 是 delete，或是一条「内容已经空了」的 put 都算已对齐
            if (record.op === 'delete' || !hasDraftContent(record.value)) this.clearPendingField(owner, field);
            return;
        }
        if (record.op === 'put' && JSON.stringify(record.value) === sentPut) this.clearPendingField(owner, field);
    }

    /** 草稿通道（RPC）由 store 注入；没注入就是配置错误，直接抛 */
    private requireTransport(): DraftsTransport {
        if (this.transport === undefined) throw new Error('草稿通道未配置（RPC 客户端还没初始化）');
        return this.transport;
    }
}

/** 全局单例：三个 surface + 侧栏共用同一份镜像 */
export const drafts = new DraftStore();

/** 读某条草稿的当前镜像值（命令式场景：切换实体时决定要不要恢复草稿） */
export function draftValueOf(owner: string, field: string): unknown {
    return drafts.valueOf(owner, field);
}

if (typeof window !== 'undefined') {
    // 关闭 / 刷新时尽力把还没写出去的字发一次（正常切房间由组件 flush）。
    // 这一瞬的 WS 发包不保证到得了服务端 —— 保证不丢的是 setValue/clear 同步写的 localStorage 兜底，
    // 下次启动 DraftStore 构造函数会把它合并回来并补写。
    window.addEventListener('pagehide', () => {
        void drafts.flush();
    });
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') void drafts.flush();
    });
}

function browserLocalStorage(): DraftPendingStorage | null {
    try {
        if (typeof localStorage === 'undefined') return null;
        return localStorage;
    } catch {
        return null;
    }
}

// ─── React 适配（hook 放这里，避免再拆一个文件）────────────────────

export function useDraft(
    owner: string,
    field = 'composer',
): {
    text: string;
    setText: (text: string) => void;
    clear: () => void;
    clearIfMatches: (expected: string) => void;
    status: DraftStatus;
    error?: string;
    loaded: boolean;
} {
    React.useEffect(() => {
        void drafts.ensure(owner);
    }, [owner]);

    const text = React.useSyncExternalStore(
        drafts.subscribe,
        () => drafts.textOf(owner, field),
        () => '',
    );
    const status = React.useSyncExternalStore(
        drafts.subscribe,
        () => drafts.statusOf(owner),
        () => 'idle' as DraftStatus,
    );
    const loaded = React.useSyncExternalStore(
        drafts.subscribe,
        () => drafts.loadedOf(owner),
        () => false,
    );
    const error = React.useSyncExternalStore(
        drafts.subscribe,
        () => drafts.errorOf(owner),
        () => undefined,
    );

    return {
        text,
        setText: (next) => drafts.setText(owner, field, next),
        clear: () => drafts.clear(owner, field),
        clearIfMatches: (expected) => drafts.clearIfMatches(owner, field, expected),
        status,
        ...(error === undefined ? {} : { error }),
        loaded,
    };
}

/** 侧栏 ✎：订阅"这个容器有没有未提交输入" */
export function useHasDraft(owner: string): boolean {
    return React.useSyncExternalStore(
        drafts.subscribe,
        () => drafts.hasDraft(owner),
        () => false,
    );
}

/** 通用版（草稿是任意结构时用，比如提问卡的 { selected, fields, text }）*/
export function useDraftValue<T>(
    owner: string,
    field: string,
): {
    /** undefined = 还没输入过（或服务端没有）；结构归一化交给调用方 */
    value: T | undefined;
    setValue: (value: T) => void;
    update: (fn: (previous: T | undefined) => T) => void;
    clear: () => void;
    clearIfValueMatches: (expected: unknown) => void;
    loaded: boolean;
} {
    React.useEffect(() => {
        void drafts.ensure(owner);
    }, [owner]);

    const value = React.useSyncExternalStore(
        drafts.subscribe,
        () => drafts.valueOf(owner, field) as T | undefined,
        () => undefined,
    );
    const loaded = React.useSyncExternalStore(
        drafts.subscribe,
        () => drafts.loadedOf(owner),
        () => false,
    );

    // 回调按 owner+field 稳定：AskCard 的 effect 拿它当依赖不会每帧重跑
    const setValue = React.useCallback((next: T) => drafts.setValue(owner, field, next), [owner, field]);
    const update = React.useCallback(
        (fn: (previous: T | undefined) => T) =>
            drafts.setValue(owner, field, fn(drafts.valueOf(owner, field) as T | undefined)),
        [owner, field],
    );
    const clear = React.useCallback(() => drafts.clear(owner, field), [owner, field]);
    const clearIfValueMatches = React.useCallback(
        (expected: unknown) => drafts.clearIfValueMatches(owner, field, expected),
        [owner, field],
    );

    return { value, setValue, update, clear, clearIfValueMatches, loaded };
}

// ─── 表单级统一用法（docs/drafts-design.md §方案 B）────────────────────

/** 整表单草稿：value = 草稿值合并 initial（草稿没有的字段用 initial 兜底）；
 *  生命周期：用户输入 update → 防抖写；提交成功 clearIfMatches；取消 clear；误关（Esc / 遮罩）保留 */
export interface DraftForm<T> {
    /** 当前应显示的值：有草稿 = {...initial, ...draft}，否则 = initial */
    value: T;
    /** 有没有草稿（✎ / 提示用） */
    hasDraft: boolean;
    /** 整份写（用户编辑后调） */
    set: (value: T) => void;
    /** 局部改（合并到当前值上） */
    update: (patch: Partial<T> | ((previous: T) => T)) => void;
    /** 清掉草稿（显式取消 / 放弃） */
    clear: () => void;
    /** 提交成功后只清「还是我发出去那版」的草稿 */
    clearIfMatches: (expected: T) => void;
    status: DraftStatus;
    error?: string;
    loaded: boolean;
}

/**
 * 整表单草稿（对话框 / 设置页长表单）。
 *
 * 例子：
 * ```ts
 * const form = useDraftForm('dlg:create-task:proj:diy', 'create-task', { name: '' });
 * // form.value.name / form.update({ name }) / form.clearIfMatches(sent)
 * ```
 * owner / formId 约定：owner 见文件头三级约定；field 由 formId 拼成 `form:<formId>`。
 */
export function useDraftForm<T extends Record<string, unknown>>(
    owner: string,
    formId: string,
    initial: T,
): DraftForm<T> {
    const field = formField(formId);
    React.useEffect(() => {
        void drafts.ensure(owner);
    }, [owner]);

    const stored = React.useSyncExternalStore(
        drafts.subscribe,
        () => drafts.valueOf(owner, field) as T | undefined,
        () => undefined,
    );
    const status = React.useSyncExternalStore(
        drafts.subscribe,
        () => drafts.statusOf(owner),
        () => 'idle' as DraftStatus,
    );
    const loaded = React.useSyncExternalStore(
        drafts.subscribe,
        () => drafts.loadedOf(owner),
        () => false,
    );
    const error = React.useSyncExternalStore(
        drafts.subscribe,
        () => drafts.errorOf(owner),
        () => undefined,
    );

    // initial 每次渲染都是新字面量：用 effect 同步 ref，回调里读最新值（渲染期不写 ref）
    const initialRef = React.useRef(initial);
    React.useEffect(() => {
        initialRef.current = initial;
    });

    const set = React.useCallback((next: T) => drafts.setValue(owner, field, next), [owner, field]);
    const update = React.useCallback(
        (patch: Partial<T> | ((previous: T) => T)) => {
            const raw = drafts.valueOf(owner, field) as T | undefined;
            const base: T = raw === undefined ? initialRef.current : { ...initialRef.current, ...raw };
            const next: T = typeof patch === 'function' ? patch(base) : { ...base, ...patch };
            drafts.setValue(owner, field, next);
        },
        [owner, field],
    );
    const clear = React.useCallback(() => drafts.clear(owner, field), [owner, field]);
    const clearIfMatches = React.useCallback(
        (expected: T) => drafts.clearIfValueMatches(owner, field, expected),
        [owner, field],
    );

    const value: T = stored === undefined ? initial : { ...initial, ...stored };
    return {
        value,
        hasDraft: stored !== undefined && hasDraftContent(stored),
        set,
        update,
        clear,
        clearIfMatches,
        status,
        ...(error === undefined ? {} : { error }),
        loaded,
    };
}

/**
 * 给已有局部 state 的表单接草稿（设置页 / TanStack 表单等）：
 *   · 草稿加载完（或确认没有）后，**一次**把草稿值灌回局部 state（没有草稿不动）；
 *   · 之后局部 state 变化就写进草稿（挂载时的初始值不算用户编辑，不写）。
 * 调用方自己决定什么时候 clearIfMatches / clear。
 */
export function useDraftFormSync<T extends Record<string, unknown>>(
    owner: string,
    formId: string,
    initial: T,
    state: T,
    setState: (next: T) => void,
): {
    hasDraft: boolean;
    loaded: boolean;
    status: DraftStatus;
    error?: string;
    clear: () => void;
    clearIfMatches: (expected: T) => void;
} {
    const draft = useDraftForm(owner, formId, initial);
    const applied = React.useRef(false);
    const lastApplied = React.useRef(state);
    const initialRef = React.useRef(initial);

    React.useEffect(() => {
        initialRef.current = initial;
    });

    React.useEffect(() => {
        if (applied.current || !draft.loaded) return;
        applied.current = true;
        if (draft.hasDraft) {
            lastApplied.current = draft.value;
            setState(draft.value);
        }
    }, [draft.loaded, draft.hasDraft, draft.value, setState]);

    React.useEffect(() => {
        if (!applied.current) return;
        if (stableKey(state) === stableKey(lastApplied.current)) return;
        lastApplied.current = state;
        // 改回初始值 = 没有草稿（表单空了 / 保存后被 reset）：有旧草稿就清掉，不写新草稿
        if (stableKey(state) === stableKey(initialRef.current)) {
            if (draft.hasDraft) draft.clear();
            return;
        }
        draft.set(state);
        // draft.set 按 owner+formId 稳定；state 变化才跑
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [state]);

    return {
        hasDraft: draft.hasDraft,
        loaded: draft.loaded,
        status: draft.status,
        ...(draft.error === undefined ? {} : { error: draft.error }),
        clear: draft.clear,
        clearIfMatches: draft.clearIfMatches,
    };
}
