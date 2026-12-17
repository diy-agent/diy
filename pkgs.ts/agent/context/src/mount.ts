// src/mount.ts
// 🎯 可挂载上下文资源（u15）：业务无关的挂载层 —— namespace:key 注册、挂载 / 卸载、持久化钩子。
//
// ── 为什么在机制层（context 是空壳）──
//   context 只认「顶层键 → 值」的 provider 与「path → 原子单元」的增量；它不知道技能 / 文件 /
//   别的业务。这层只做四件事：
//     ① namespace 注册：谁提供可挂项（`skill` 命名空间由宿主注册，context 不认它）
//     ② 挂载集：当前挂了哪些 `namespace:key`（一个有序的 id 集合）
//     ③ provider：顶层键 `mounts` → `{ [id]: 值 }` —— 挂载项因此天然是**动态单元**
//        （`mounts['skill:名']`），走行内既有的 step-delta 增量 / 跨轮重放 / 卸载落 `null`；
//     ④ 持久化钩子：`initial` 恢复 + `onChange` 落盘（怎么存是宿主的事，机制层不碰 IO）。
//
// ── 判据 ──
//   · 挂载集只存 id（`namespace:key`），不存值 —— 值是现算的（`read()`），所以资源本身
//     更新会自动进下一个增量，不需要「重新挂」。
//   · 卸载 = 从集合里删掉 ⇒ `mounts` 里那个 key 消失 ⇒ 动态单元整体消失 ⇒ 增量落 `null`
//     （step-delta 的既有契约：`prev.tree.places` 并集兜住消失的单元）。
//   · `read()` 返回 `undefined` / `null` 的挂载项不投值（与 provider 的「缺席」同义）；
//     全挂不出一条值 ⇒ `mounts` 整节缺席（不造空对象）。
//   · 同名 namespace 再注册可回滚（返回值把旧的接回来）—— 测试 / 换实现用。

import type { ContextProvider } from './provider.js';
import type { SchemaDoc } from './schema/schema-doc.js';

/** 挂载 id 的类型别名：`namespace:key`（如 `skill:diy-dev`） */
export type MountId = string;

/** 一个可挂项（namespace 下的一种 key） */
export interface MountEntry {
    /** namespace 内的稳定 key（skill 命名空间里就是技能名） */
    readonly key: string;
    /** 一句话说明（「可挂什么」清单里给人/模型看） */
    readonly desc?: string;
    /** 当前值（现算）；`undefined` / `null` = 此刻给不出（不投） */
    read(): unknown;
}

export interface MountNamespaceSpec {
    /** namespace 的一句话说明 */
    readonly desc?: string;
    /** 当前这个 namespace 下可挂的项（每次 list 现算，不缓存） */
    entries(): readonly MountEntry[];
}

/** 可挂清单里的一项（含当前是否已挂） */
export interface MountItemInfo {
    readonly id: MountId;
    readonly namespace: string;
    readonly key: string;
    readonly desc?: string;
    readonly mounted: boolean;
}

export interface MountResult {
    readonly ok: boolean;
    /** 失败原因（人话）；ok=true 时不带 */
    readonly reason?: string;
}

export interface MountLayer {
    /** context 的 `mounts` provider（key = `mounts`；值是 `挂载 id → 值` 的 map） */
    readonly provider: ContextProvider;
    /** 注册一个 namespace（同名再注册返回值把旧的接回来） */
    register(namespace: string, spec: MountNamespaceSpec): () => void;
    /** 可挂清单（当前所有 namespace 的 entries，含是否已挂） */
    list(): MountItemInfo[];
    /** 当前已挂 id（字典序；持久化用） */
    mounted(): MountId[];
    isMounted(id: MountId): boolean;
    mount(id: MountId): MountResult;
    unmount(id: MountId): MountResult;
    /** 当前已挂项的值（`id → 值`）；一项都投不出来 = undefined */
    values(): Record<string, unknown> | undefined;
    /** 持久化用的快照：已挂 id 的有序副本 */
    snapshot(): MountId[];
}

/** 顶层 vars 键（与 globals schema 的 `mounts` 一致） */
export const MOUNTS_KEY = 'mounts';

export interface MountLayerOptions {
    /** 持久化恢复的已挂 id（未注册 namespace 的也先留着，等它注册） */
    readonly initial?: readonly MountId[];
    /** 挂载集变化（mount / unmount 真改了集合）时回调 —— 宿主在这里落盘 */
    readonly onChange?: (mounted: readonly MountId[]) => void;
}

const NAMESPACE_RE = /^[a-z][a-z0-9_-]*$/;
/** key 段：非空、不含空白与冒号（id 用第一个冒号切分） */
const KEY_RE = /^[^\s:]+$/;

/** 拼挂载 id：`namespace` + `:` + `key` */
export function mountIdOf(namespace: string, key: string): MountId {
    return `${namespace}:${key}`;
}

/** 解挂载 id；非法（缺冒号 / 空段 / namespace 不合法）返回 null */
export function parseMountId(id: MountId): { namespace: string; key: string } | null {
    const at = id.indexOf(':');
    if (at <= 0 || at === id.length - 1) return null;
    const namespace = id.slice(0, at);
    const key = id.slice(at + 1);
    if (!NAMESPACE_RE.test(namespace) || !KEY_RE.test(key)) return null;
    return { namespace, key };
}

const MOUNTS_HELP: SchemaDoc = {
    desc: '挂载的上下文资源（键 = `namespace:key`，如 `skill:名`；值 = 该资源提供的内容；空则整节跳过）',
    type: 'object',
};

export function createMountLayer(opts: MountLayerOptions = {}): MountLayer {
    const namespaces = new Map<string, MountNamespaceSpec>();
    const mounted = new Set<MountId>();
    for (const raw of opts.initial ?? []) {
        if (parseMountId(raw) !== null) mounted.add(raw);
    }
    const sortedMounted = (): MountId[] => [...mounted].sort();
    const notify = (): void => {
        opts.onChange?.(sortedMounted());
    };
    const entriesOf = (namespace: string, key: string): MountEntry | undefined => {
        const spec = namespaces.get(namespace);
        if (spec === undefined) return undefined;
        return spec.entries().find((entry) => entry.key === key);
    };
    const list = (): MountItemInfo[] => {
        const out: MountItemInfo[] = [];
        for (const namespace of [...namespaces.keys()].sort()) {
            const spec = namespaces.get(namespace);
            if (spec === undefined) continue;
            for (const entry of spec.entries()) {
                const id = mountIdOf(namespace, entry.key);
                out.push({
                    id,
                    namespace,
                    key: entry.key,
                    ...(entry.desc === undefined ? {} : { desc: entry.desc }),
                    mounted: mounted.has(id),
                });
            }
        }
        return out;
    };
    const layer: MountLayer = {
        provider: {
            key: MOUNTS_KEY,
            help: MOUNTS_HELP,
            provide: () => layer.values(),
        },
        register(namespace, spec) {
            if (!NAMESPACE_RE.test(namespace)) {
                throw new Error(`命名空间不合法：${namespace}（小写字母开头，只含小写字母/数字/_/-）`);
            }
            const previous = namespaces.get(namespace);
            namespaces.set(namespace, spec);
            return () => {
                if (previous === undefined) namespaces.delete(namespace);
                else namespaces.set(namespace, previous);
            };
        },
        list,
        mounted: sortedMounted,
        isMounted: (id) => mounted.has(id),
        mount(id) {
            const parsed = parseMountId(id);
            if (parsed === null) return { ok: false, reason: `挂载 id 不合法：${id}（要 namespace:key）` };
            if (!namespaces.has(parsed.namespace)) {
                return { ok: false, reason: `没有注册命名空间「${parsed.namespace}」` };
            }
            if (entriesOf(parsed.namespace, parsed.key) === undefined) {
                return { ok: false, reason: `可挂清单里没有「${id}」` };
            }
            if (!mounted.has(id)) {
                mounted.add(id);
                notify();
            }
            return { ok: true };
        },
        unmount(id) {
            if (parseMountId(id) === null) return { ok: false, reason: `挂载 id 不合法：${id}` };
            if (mounted.delete(id)) notify();
            return { ok: true };
        },
        values() {
            const out: Record<string, unknown> = {};
            for (const id of sortedMounted()) {
                const parsed = parseMountId(id);
                if (parsed === null) continue;
                const entry = entriesOf(parsed.namespace, parsed.key);
                if (entry === undefined) continue;
                const value = entry.read();
                if (value === undefined || value === null) continue;
                out[id] = value;
            }
            return Object.keys(out).length === 0 ? undefined : out;
        },
        snapshot: sortedMounted,
    };
    return layer;
}
