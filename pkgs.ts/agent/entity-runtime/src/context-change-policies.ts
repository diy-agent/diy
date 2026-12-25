// context-change-policies.ts —— 房间上下文的「变更策略」（u34 批 17）。
//
// 依赖倒置：`@diy-agent/context` 机制层只认 `ChangePolicy` 接口（按根键查 + 调用）；
// 「各单元旧值/新值长什么样、怎么翻译成 updates 事件」这种结构知识在这里。
//
// 第一批（2026-12-25 裁定）：journal / agent_md_chain / batches / requirements / docs。
// 原则：**能无损表达才翻译成 updates，否则一律 `{ via: 'vars' }`**（回退原 vars 增量，绝不两路同投）。
// 不做「合成 updated 兜底」：旧值是约束而新值没给时 cursor 却推进，模型会按旧规则继续干活。

import { hashValue, type ChangePolicy, type UpdateItem } from '@diy-agent/context';

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** 浅比较两个对象：返回「语义变了」的字段子集（没变 → null） */
function changedFieldsOf(prev: unknown, next: unknown): Record<string, unknown> | null {
    if (!isRecord(prev) || !isRecord(next)) return null;
    const out: Record<string, unknown> = {};
    for (const key of new Set([...Object.keys(prev), ...Object.keys(next)])) {
        const a = prev[key];
        const b = next[key];
        if (hashValue(a) !== hashValue(b)) out[key] = b;
    }
    return Object.keys(out).length > 0 ? out : null;
}

/**
 * 行级最小 diff：只列公共前后缀之间变化的那几行（`-旧` / `+新`）。
 * 空串 = 正文没变（调用方据此回退 vars）。
 */
function lineDiffOf(prev: string, next: string): string {
    if (prev === next) return '';
    const a = prev.split('\n');
    const b = next.split('\n');
    let head = 0;
    while (head < a.length && head < b.length && a[head] === b[head]) head++;
    let tail = 0;
    while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail])
        tail++;
    const removed = a.slice(head, a.length - tail);
    const added = b.slice(head, b.length - tail);
    return [...removed.map((line) => `-${line}`), ...added.map((line) => `+${line}`)].join('\n');
}

// ── journal ────────────────────────────────────────────────────────────

/** 取 `{ entries: [...] }` 里的 entries；单元不存在返回 undefined，形状不对返回 null（调用方回退 vars） */
function entriesOf(v: unknown): readonly unknown[] | null | undefined {
    if (v === undefined || v === null) return undefined;
    if (!isRecord(v)) return null;
    const entries = v['entries'];
    if (!Array.isArray(entries)) return null;
    return entries;
}

/**
 * journal 的变化策略（纯函数，不读库、不生成时间）：
 * - 纯追加（prev 是 next 的完整前缀）→ `added` + 新增条目（值 = 新增 entries 数组）；
 * - 其余（改写 / 截断 / 轮转 / 形状不对）→ `{ via: 'vars' }`（原 vars 增量完整新值照旧投）。
 */
export function journalChangePolicy(): ChangePolicy {
    return (change) => {
        if (change.kind === 'remove') return { via: 'updates', items: [{ op: 'deleted', path: change.path }] };
        const prev = entriesOf(change.prev);
        const next = entriesOf(change.next);
        if (prev === null || next === null || next === undefined) return { via: 'vars' };
        if (prev === undefined) {
            if (next.length === 0) return { via: 'vars' };
            return { via: 'updates', items: [{ op: 'added', path: change.path, value: [...next] }] };
        }
        if (next.length <= prev.length) return { via: 'vars' };
        // 每条按值 hash 比：重复同文的两条也要一一对上（不能按 time+text 判唯一）
        for (let i = 0; i < prev.length; i++) {
            if (hashValue(prev[i]) !== hashValue(next[i])) return { via: 'vars' };
        }
        return { via: 'updates', items: [{ op: 'added', path: change.path, value: next.slice(prev.length) }] };
    };
}

// ── agent_md_chain ─────────────────────────────────────────────────────

/** AGENTS.md 链的单元值：`{ scope, content }` */
function chainItemOf(v: unknown): { scope: string; content: string } | null {
    if (!isRecord(v)) return null;
    const scope = v['scope'];
    const content = v['content'];
    if (typeof scope !== 'string' || typeof content !== 'string') return null;
    return { scope, content };
}

/**
 * agent_md_chain 的变化策略（每个文件一个单元，path 已带文件路径）：
 * - 新增：`added` + `{ scope, content }`（新出现的一份本来就该给全文）；
 * - 正文变了：`updated` + 行级 `diff`（不重发整份；`value.scope` 变了就带上新 scope）；
 * - 删了：`deleted`（旧规则必须明确作废，不能只说「变了」）；形状不对 → vars。
 */
export function agentMdChainChangePolicy(): ChangePolicy {
    return (change) => {
        if (change.kind === 'remove') return { via: 'updates', items: [{ op: 'deleted', path: change.path }] };
        const next = chainItemOf(change.next);
        if (next === null) return { via: 'vars' };
        if (change.kind === 'add' || change.prev === undefined || change.prev === null) {
            return { via: 'updates', items: [{ op: 'added', path: change.path, value: next }] };
        }
        const prev = chainItemOf(change.prev);
        if (prev === null) return { via: 'vars' };
        const diff = lineDiffOf(prev.content, next.content);
        const scopeChanged = prev.scope !== next.scope;
        if (diff === '' && !scopeChanged) return { via: 'vars' };
        return {
            via: 'updates',
            items: [
                {
                    op: 'updated',
                    path: change.path,
                    ...(diff === '' ? {} : { diff }),
                    ...(scopeChanged ? { value: { scope: next.scope } } : {}),
                },
            ],
        };
    };
}

// ── docs ───────────────────────────────────────────────────────────────

/** docs 的一个挂载根单元值：`{ 相对路径: { size, desc? } }` */
function docTreeOf(v: unknown): Record<string, unknown> | null {
    if (!isRecord(v)) return null;
    for (const meta of Object.values(v)) if (!isRecord(meta)) return null;
    return v;
}

/**
 * docs 的变化策略（单元 = 一个挂载根，值 = 挂载根内的 md 元数据 map）：
 * 键（相对路径）增删 → `added` / `deleted` + `key`；同一文件元数据变了 → `updated` + `key`。
 * 注意：只有 `size/desc` 元数据 —— 等长正文改动且 desc 不变时 vars diff 本身看不到（不声称覆盖）。
 */
export function docsChangePolicy(): ChangePolicy {
    return (change) => {
        if (change.kind === 'remove') return { via: 'updates', items: [{ op: 'deleted', path: change.path }] };
        const next = docTreeOf(change.next);
        if (next === null) return { via: 'vars' };
        if (change.prev === undefined || change.prev === null) {
            const items: UpdateItem[] = Object.entries(next).map(([rel, meta]) => ({
                op: 'added',
                path: change.path,
                key: rel,
                value: meta,
            }));
            return items.length === 0 ? { via: 'vars' } : { via: 'updates', items };
        }
        const prev = docTreeOf(change.prev);
        if (prev === null) return { via: 'vars' };
        const items: UpdateItem[] = [];
        for (const rel of Object.keys(prev)) {
            if (!(rel in next)) items.push({ op: 'deleted', path: change.path, key: rel });
        }
        for (const [rel, meta] of Object.entries(next)) {
            if (!(rel in prev)) items.push({ op: 'added', path: change.path, key: rel, value: meta });
            else if (hashValue(prev[rel]) !== hashValue(meta))
                items.push({ op: 'updated', path: change.path, key: rel, value: meta });
        }
        if (items.length === 0) return { via: 'vars' };
        return { via: 'updates', items };
    };
}

// ── batches ────────────────────────────────────────────────────────────

/**
 * batches 的变化策略（单元 = 一个批 `batches['17']`，值 = 该批对象）：
 * - 新增：`added` + 整批；更新：`updated` + **只变了的顶层字段**（不重发整批/整串需求）；
 * - 从视图消失：`deleted`（注意：closures 是「未关闭批次的投影」——消失 = closed 或删了，
 *   why 写清「不再出现在未完成批次视图」而不是断言物理删除）。
 */
export function batchesChangePolicy(): ChangePolicy {
    return (change) => {
        if (change.kind === 'remove') {
            return {
                via: 'updates',
                items: [{ op: 'deleted', path: change.path, why: '不再出现在未完成批次视图（已收或已删）' }],
            };
        }
        const next = change.next;
        if (!isRecord(next)) return { via: 'vars' };
        if (change.kind === 'add' || change.prev === undefined || change.prev === null) {
            return { via: 'updates', items: [{ op: 'added', path: change.path, value: next }] };
        }
        const changed = changedFieldsOf(change.prev, next);
        if (changed === null) return { via: 'vars' };
        return { via: 'updates', items: [{ op: 'updated', path: change.path, value: changed }] };
    };
}

// ── requirements（汇总单元 counts + hint）───────────────────────────────

/**
 * requirements 的变化策略：体积小（counts + hint），但它是「给下一步做什么」的提醒，
 * 显性化后模型能一眼看出「提醒/计数变了」而不是去比 vars。
 */
export function requirementsChangePolicy(): ChangePolicy {
    return (change) => {
        if (change.kind === 'remove') return { via: 'updates', items: [{ op: 'deleted', path: change.path }] };
        const next = change.next;
        if (!isRecord(next)) return { via: 'vars' };
        if (change.kind === 'add' || change.prev === undefined || change.prev === null) {
            return { via: 'updates', items: [{ op: 'added', path: change.path, value: next }] };
        }
        const changed = changedFieldsOf(change.prev, next);
        if (changed === null) return { via: 'vars' };
        return { via: 'updates', items: [{ op: 'updated', path: change.path, value: changed }] };
    };
}

// ── 第二批：标量单元（skills / api / guard / history / identity）───────

/**
 * 标量值单元的变化策略（map 的每个 key 是一个单元时值就是 desc / 域摘要串；
 * guard / history / identity 则是整节一个字符串）：
 * 新增 → added + 新值；改值 → updated + 新值；删除 → deleted；值不是字符串 → vars。
 */
export function scalarChangePolicy(): ChangePolicy {
    return (change) => {
        if (change.kind === 'remove') return { via: 'updates', items: [{ op: 'deleted', path: change.path }] };
        if (typeof change.next !== 'string') return { via: 'vars' };
        if (change.kind === 'add' || change.prev === undefined || change.prev === null) {
            return { via: 'updates', items: [{ op: 'added', path: change.path, value: change.next }] };
        }
        if (typeof change.prev !== 'string') return { via: 'vars' };
        if (change.prev === change.next) return { via: 'vars' };
        return { via: 'updates', items: [{ op: 'updated', path: change.path, value: change.next }] };
    };
}

// ── mounts（挂载项：`mounts['skill:名']` → { path, dir, content }）──────

/**
 * mounts 的变化策略（单元 = 一个挂载项）：
 * - 新增：`added` + 整项（新挂上的技能正文本来就该给全文）；
 * - 正文变了：`updated` + 行级 `diff`（不重发整份正文）+ 其余字段变化（path / dir 等）走 `value`；
 * - 卸载：`deleted`；形状不对 / 无法损失表达 → vars。
 */
export function mountsChangePolicy(): ChangePolicy {
    return (change) => {
        if (change.kind === 'remove') return { via: 'updates', items: [{ op: 'deleted', path: change.path }] };
        const next = change.next;
        if (!isRecord(next)) return { via: 'vars' };
        if (change.kind === 'add' || change.prev === undefined || change.prev === null) {
            return { via: 'updates', items: [{ op: 'added', path: change.path, value: next }] };
        }
        const prev = change.prev;
        if (!isRecord(prev)) return { via: 'vars' };
        const changed = changedFieldsOf(prev, next);
        if (changed === null) return { via: 'vars' };
        let diff: string | undefined;
        const rest: Record<string, unknown> = { ...changed };
        const prevContent = prev['content'];
        const nextContent = next['content'];
        if (typeof prevContent === 'string' && typeof nextContent === 'string' && prevContent !== nextContent) {
            diff = lineDiffOf(prevContent, nextContent);
            delete rest['content'];
            if (diff === '') return { via: 'vars' };
        } else if ('content' in changed) {
            // 正文形状变了（非字符串）→ 无法无损表达，回退 vars
            return { via: 'vars' };
        }
        const hasRest = Object.keys(rest).length > 0;
        if (diff === undefined && !hasRest) return { via: 'vars' };
        return {
            via: 'updates',
            items: [
                {
                    op: 'updated',
                    path: change.path,
                    ...(diff === undefined ? {} : { diff }),
                    ...(hasRest ? { value: rest } : {}),
                },
            ],
        };
    };
}

// ── 顶层对象单元（chat / loop / dirs / diy / cwd）────────────────────

/**
 * 顶层对象单元的变化策略：只给变了的顶层字段（不重发整节）。
 * 与 batches 的区别：这些单元不会「从视图消失」以外的理由变化，`deleted` 不带 why。
 */
export function recordFieldsChangePolicy(): ChangePolicy {
    return (change) => {
        if (change.kind === 'remove') return { via: 'updates', items: [{ op: 'deleted', path: change.path }] };
        const next = change.next;
        if (!isRecord(next)) return { via: 'vars' };
        if (change.kind === 'add' || change.prev === undefined || change.prev === null) {
            return { via: 'updates', items: [{ op: 'added', path: change.path, value: next }] };
        }
        if (!isRecord(change.prev)) return { via: 'vars' };
        const changed = changedFieldsOf(change.prev, next);
        if (changed === null) return { via: 'vars' };
        return { via: 'updates', items: [{ op: 'updated', path: change.path, value: changed }] };
    };
}

/** 环境开关（lab）：`DIY_CONTEXT_UPDATES=1` 才启用 updates 段（缺省关，保持旧 help 与 wire） */
export function contextUpdatesFromEnv(env: Record<string, string | undefined> = process.env): boolean {
    return env['DIY_CONTEXT_UPDATES'] === '1';
}

/**
 * 事件化单元的策略表（根键 → 翻译器）。
 * 第一批（2026-12-25）：journal / agent_md_chain / docs / batches / requirements；
 * 第二批（u35）：skills / api / mounts / chat / loop / dirs / diy / cwd / task / guard / history / identity。
 * 注意粒度：`task.*` 是逐字段单元（值是标量，如 `task.state`），所以 task 也走标量策略；
 * `chat.members` 是对象单元，走 record 策略。
 * 唯一不事件化的是 `self`：每步都变、体积也小 —— 转成 updates 只是把同一份数换个信封键，
 * 还会每步制造一条事件噪点；静态节也顺带给策略（它们不变，不会产生事件）。
 */
export function chatChangePolicies(): ReadonlyMap<string, ChangePolicy> {
    const scalar = scalarChangePolicy();
    const record = recordFieldsChangePolicy();
    return new Map<string, ChangePolicy>([
        ['journal', journalChangePolicy()],
        ['agent_md_chain', agentMdChainChangePolicy()],
        ['docs', docsChangePolicy()],
        ['batches', batchesChangePolicy()],
        ['requirements', requirementsChangePolicy()],
        ['skills', scalar],
        ['api', scalar],
        ['guard', scalar],
        ['history', scalar],
        ['identity', scalar],
        ['task', scalar],
        ['mounts', mountsChangePolicy()],
        ['chat', record],
        ['loop', record],
        ['dirs', record],
        ['diy', record],
        ['cwd', record],
    ]);
}
