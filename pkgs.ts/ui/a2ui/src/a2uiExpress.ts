// a2uiExpress —— 把 A2UI Express 紧凑 DSL 编译成 A2UI 1.0 消息（官方 @a2ui/agent SDK）。
//
// Express 是 A2UI 的模型侧格式（`specification/inference_formats/express`）：
// 模型一行写一个组件（`root = Column([title])`），宿主侧用 `@a2ui/agent` 的
// 编译器按 catalog schema 校验并展开成标准 1.0 JSON —— 模型不用写括号/引号，
// token 比 JSON 少一半左右（官方口径 55%~70%）。
//
// 这里只做「给定一段 Express 文本 → 编译出一组 1.0 消息」，渲染仍交给 A2uiBlock。

import {
    A2uiGenerator,
    CatalogConfig,
    ExpressFormatFactory,
    InMemoryCatalogProvider,
    type A2uiRequestProcessor,
    type RendererCapabilities,
} from '@a2ui/agent';
import { basicCatalog } from '@a2ui/web_core/catalogs/basic/v1';
import type { AgentToRendererMessage } from '@a2ui/web_core/v1_0';

/** 渲染器能力声明：只支持 1.0 + Basic Catalog（与聊天里用的那份一致） */
const CAPS: Record<string, RendererCapabilities> = {
    '1.0': { supportedCatalogIds: [basicCatalog.id] },
};

let createProcessor: ((surfaceId: string) => A2uiRequestProcessor) | undefined;

/**
 * 惰性建 SDK（一次性、模块级缓存）：CatalogConfig 从 basicCatalog.toJson() 来，
 * 不必额外打包一份 catalog.json；@a2ui/agent 的解析器（ANTLR）较重，第一次编译才加载。
 */
function processorFor(surfaceId: string): A2uiRequestProcessor {
    if (createProcessor === undefined) {
        const doc = (basicCatalog as unknown as { toJson: () => Record<string, unknown> }).toJson();
        const config = new CatalogConfig(new InMemoryCatalogProvider(doc).load());
        const generator = new A2uiGenerator([config]);
        createProcessor = (id) => generator.createProcessor(CAPS, new ExpressFormatFactory({ surfaceId: id }));
    }
    return createProcessor(surfaceId);
}

export type ExpressCompileResult = { messages: AgentToRendererMessage[] } | { error: string };

type UnknownRecord = Record<string, unknown>;

/** 一处指向组件 id 的引用（owner = 引用方组件 id，field = 字段路径） */
interface ComponentRef {
    owner: string;
    field: string;
}

/** 收集一个组件里所有「指向别的组件 id」的字段（Basic Catalog：children / child / tabs[].child / trigger / content） */
function collectComponentRefs(component: UnknownRecord): { field: string; id: string }[] {
    const refs: { field: string; id: string }[] = [];
    const addValue = (field: string, value: unknown): void => {
        if (typeof value === 'string') {
            if (value !== '') refs.push({ field, id: value });
            return;
        }
        if (Array.isArray(value)) {
            value.forEach((entry, index) => addValue(`${field}[${index}]`, entry));
            return;
        }
        // 动态列表模板：{ path, componentId }
        if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
            const componentId = (value as UnknownRecord).componentId;
            if (typeof componentId === 'string' && componentId !== '') {
                refs.push({ field: `${field}.componentId`, id: componentId });
            }
        }
    };
    if (Array.isArray(component.children)) {
        component.children.forEach((child, index) => addValue(`children[${index}]`, child));
    } else {
        addValue('children', component.children);
    }
    addValue('child', component.child);
    if (Array.isArray(component.tabs)) {
        component.tabs.forEach((tab, index) => {
            if (tab !== null && typeof tab === 'object') {
                addValue(`tabs[${index}].child`, (tab as UnknownRecord).child);
            }
        });
    }
    addValue('trigger', component.trigger);
    addValue('content', component.content);
    return refs;
}

/** 单值组件引用字段（Basic Catalog：Card.child / Modal.trigger / Modal.content） */
const SINGLE_REF_FIELDS = ['child', 'trigger', 'content'] as const;

/**
 * `Card([t1, t2])` 这类写法：单值引用字段吃了数组（catalog 里 child 只能是单个组件 id）。
 * 不兜底的话 t1/t2 从 root 连不上，报错是「组件定义了但没人引用」——看不出是 Card 写错了。
 * 这里兜底成 Column：1 个元素直接取那一项；多个元素新建一个 Column 挂进去。
 */
function repairArrayRefs(messages: AgentToRendererMessage[]): void {
    for (const message of messages) {
        const record = message as unknown as UnknownRecord;
        for (const key of ['createSurface', 'updateComponents'] as const) {
            const holder = record[key];
            if (holder === null || typeof holder !== 'object') continue;
            const components = (holder as UnknownRecord).components;
            if (!Array.isArray(components)) continue;
            const usedIds = new Set<string>();
            for (const item of components) {
                if (item !== null && typeof item === 'object' && typeof (item as UnknownRecord).id === 'string') {
                    usedIds.add((item as UnknownRecord).id as string);
                }
            }
            const created: UnknownRecord[] = [];
            let next = 1;
            const freshId = (): string => {
                let id: string;
                do id = `col${next++}`;
                while (usedIds.has(id));
                usedIds.add(id);
                return id;
            };
            const repairRecord = (target: UnknownRecord, field: string): void => {
                const value = target[field];
                if (!Array.isArray(value)) return;
                const ids = value.filter((entry): entry is string => typeof entry === 'string');
                if (ids.length === 1) {
                    target[field] = ids[0];
                    return;
                }
                if (ids.length === 0) {
                    delete target[field];
                    return;
                }
                const id = freshId();
                created.push({ id, component: 'Column', children: ids });
                target[field] = id;
            };
            for (const item of components) {
                if (item === null || typeof item !== 'object') continue;
                const component = item as UnknownRecord;
                for (const field of SINGLE_REF_FIELDS) repairRecord(component, field);
                if (Array.isArray(component.tabs)) {
                    for (const tab of component.tabs) {
                        if (tab !== null && typeof tab === 'object') repairRecord(tab as UnknownRecord, 'child');
                    }
                }
            }
            components.push(...created);
        }
    }
}

/** Express 里「别名根」：`root = col`（root 变量指向另一个组件变量，而不是直接写组件） */
const ROOT_ALIAS_RE = /^[ \t]*root[ \t]*=[ \t]*([A-Za-z_][A-Za-z0-9_]*)[ \t]*(?:#|\/\/|--)?.*$/m;

/** 按 mapping 一次性改写组件 id 及其所有引用字段（children / child / tabs[].child / trigger / content） */
function rewriteComponentIds(components: Iterable<UnknownRecord>, mapping: Map<string, string>): void {
    const rewriteRef = (value: unknown): unknown => {
        if (typeof value === 'string') return mapping.get(value) ?? value;
        if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
            const record = value as UnknownRecord;
            const componentId = record.componentId;
            if (typeof componentId === 'string' && mapping.has(componentId)) {
                return { ...record, componentId: mapping.get(componentId) };
            }
        }
        return value;
    };
    for (const component of components) {
        if (typeof component.id === 'string') {
            const renamed = mapping.get(component.id);
            if (renamed !== undefined) component.id = renamed;
        }
        if (Array.isArray(component.children)) {
            component.children = (component.children as unknown[]).map(rewriteRef);
        } else if (component.children !== undefined) {
            component.children = rewriteRef(component.children);
        }
        for (const key of ['child', 'trigger', 'content'] as const) {
            if (component[key] !== undefined) component[key] = rewriteRef(component[key]);
        }
        if (Array.isArray(component.tabs)) {
            component.tabs = (component.tabs as unknown[]).map((tab) => {
                if (tab === null || typeof tab !== 'object') return tab;
                const record = tab as UnknownRecord;
                return record.child === undefined ? record : { ...record, child: rewriteRef(record.child) };
            });
        }
    }
}

/**
 * 规范化组件 id：渲染层不认模型起的名字 —— 根固定 `root`，其余按出现顺序改成 `c1`、`c2`…
 * （引用一并改）。模型乱起名 / 撞到保留名都不影响渲染。
 */
function normalizeComponentIds(messages: AgentToRendererMessage[]): void {
    for (const components of collectComponentsBySurface(messages).values()) {
        if (!components.has('root')) continue;
        const mapping = new Map<string, string>();
        let next = 1;
        for (const id of components.keys()) {
            if (id === 'root') continue;
            mapping.set(id, `c${next++}`);
        }
        if (mapping.size > 0) rewriteComponentIds(components.values(), mapping);
    }
}

/**
 * 独立围栏永远是「新建一个 surface」。Express 编译器遇到没有 id 为 `root` 的组件的作用域
 * （如模型写成别名 `root = col`）会当成 update 作用域，只产出 updateComponents、不带 createSurface，
 * 直接校验会报 `Surface not found for message: <surfaceId>`。这里补齐 createSurface，
 * 并把别名根指到的组件改名为 `root`。
 */
function ensureSurfacesCreated(
    messages: AgentToRendererMessage[],
    source: string,
): { messages: AgentToRendererMessage[] } | { error: string } {
    const created = new Set<string>();
    const surfaceOrder: string[] = [];
    const componentsBySurface = new Map<string, UnknownRecord[]>();
    for (const message of messages) {
        const record = message as unknown as UnknownRecord;
        for (const key of ['createSurface', 'updateComponents'] as const) {
            const holder = record[key];
            if (holder === null || typeof holder !== 'object') continue;
            const { surfaceId: sid, components } = holder as UnknownRecord;
            if (typeof sid !== 'string') continue;
            let list = componentsBySurface.get(sid);
            if (list === undefined) {
                list = [];
                componentsBySurface.set(sid, list);
                surfaceOrder.push(sid);
            }
            if (key === 'createSurface') created.add(sid);
            if (Array.isArray(components)) {
                for (const item of components) {
                    if (item !== null && typeof item === 'object') list.push(item as UnknownRecord);
                }
            }
        }
    }

    const aliasRoot = ROOT_ALIAS_RE.exec(source)?.[1];
    const prefix: AgentToRendererMessage[] = [];
    for (const sid of surfaceOrder) {
        if (created.has(sid)) continue;
        const components = componentsBySurface.get(sid) ?? [];
        if (!components.some((component) => component.id === 'root')) {
            if (aliasRoot === undefined || !components.some((component) => component.id === aliasRoot)) {
                return {
                    error:
                        'Express 需要 id 为 "root" 的根组件：写成 `root = Column([...])`（不能只写 `root = 变量` 别名）',
                };
            }
            rewriteComponentIds(components, new Map([[aliasRoot, 'root']]));
        }
        prefix.push({
            version: '1.0',
            createSurface: { surfaceId: sid, catalogId: basicCatalog.id },
        } as AgentToRendererMessage);
    }
    if (prefix.length === 0) return { messages };
    return { messages: [...prefix, ...messages] };
}

/** 按 surfaceId 收集组件定义（createSurface / updateComponents 都可能带 components） */
function collectComponentsBySurface(messages: AgentToRendererMessage[]): Map<string, Map<string, UnknownRecord>> {
    const surfaces = new Map<string, Map<string, UnknownRecord>>();
    for (const message of messages) {
        const record = message as unknown as UnknownRecord;
        for (const key of ['createSurface', 'updateComponents'] as const) {
            const holder = record[key];
            if (holder === null || typeof holder !== 'object') continue;
            const { surfaceId, components } = holder as UnknownRecord;
            if (typeof surfaceId !== 'string' || !Array.isArray(components)) continue;
            let map = surfaces.get(surfaceId);
            if (map === undefined) {
                map = new Map();
                surfaces.set(surfaceId, map);
            }
            for (const item of components) {
                if (item === null || typeof item !== 'object') continue;
                const component = item as UnknownRecord;
                if (typeof component.id === 'string') map.set(component.id, component);
            }
        }
    }
    return surfaces;
}

/**
 * 校验组件树唯一引用：同一组件 id 只能被一个父组件引用（如 c1 = Card(t1) 后 Column 又列了 t1，
 * 前端会把 t1 渲染两遍）。顺手报引用了不存在的 id、以及从 root 连不上的孤立组件。
 */
function validateComponentTree(messages: AgentToRendererMessage[]): string | undefined {
    const surfaces = collectComponentsBySurface(messages);
    if (surfaces.size === 0) return undefined;
    const problems: string[] = [];
    for (const [surfaceId, components] of surfaces) {
        const surfaceProblems: string[] = [];
        if (!components.has('root')) surfaceProblems.push('缺少 id 为 "root" 的根组件（写成 `root = Column([...])`）');
        const refsByTarget = new Map<string, ComponentRef[]>();
        for (const [owner, component] of components) {
            for (const ref of collectComponentRefs(component)) {
                const list = refsByTarget.get(ref.id) ?? [];
                list.push({ owner, field: ref.field });
                refsByTarget.set(ref.id, list);
            }
        }
        for (const [target, refs] of refsByTarget) {
            const where = refs.map((ref) => `${ref.owner}.${ref.field}`).join('、');
            if (!components.has(target)) {
                surfaceProblems.push(`引用了不存在的组件 "${target}"（${where}）`);
            } else if (refs.length > 1) {
                surfaceProblems.push(
                    `组件 "${target}" 被重复引用 ${refs.length} 次（${where}）—— 每个组件只能被一个父组件引用（Column 只列顶层块）`,
                );
            }
        }
        const orphans = [...components.keys()].filter((id) => id !== 'root' && !refsByTarget.has(id));
        if (orphans.length > 0) {
            surfaceProblems.push(`组件定义了但没人引用（从 root 连不上）：${orphans.join('、')}`);
        }
        const prefix = surfaces.size > 1 ? `surface "${surfaceId}"：` : '';
        for (const problem of surfaceProblems) problems.push(`${prefix}${problem}`);
    }
    return problems.length > 0 ? problems.join('；') : undefined;
}

/**
 * 编译一段 Express 正文（不含 `<a2ui>` 标签，围栏内容就是正文）。
 *
 * 失败（语法错 / catalog 校验不过）返回 `{ error }`，由组件显示错误 + 原代码块。
 */
export function compileA2uiExpress(source: string, surfaceId: string): ExpressCompileResult {
    try {
        const parser = processorFor(surfaceId).parser;
        // 不用 processor.parseResponse：它拿空的 RendererState 做校验，别名根（`root = col`）
        // 只产出 updateComponents → 直接报 `Surface not found`。这里自己编译 → 补齐 surface → 再校验。
        // SDK 的 wrapped 模式要求 <a2ui> 哨兵标签；围栏本身就是边界，这里套上。
        const parts = parser.unwrap(`<a2ui>\n${source}\n</a2ui>`);
        const messages = parts.flatMap((part) => (part.type === 'a2ui' ? parser.compile(part.a2uiRaw, part.isFinal) : []));
        if (messages.length === 0) {
            return { error: 'Express 没有编译出任何消息（需要一行 `root = …`）' };
        }
        const ensured = ensureSurfacesCreated(messages, source);
        if ('error' in ensured) return ensured;
        repairArrayRefs(ensured.messages);
        const treeError = validateComponentTree(ensured.messages);
        if (treeError !== undefined) return { error: treeError };
        // 校验用模型自己的名字报错（好定位）；过了校验再统一改成 root / c1… 交付渲染
        normalizeComponentIds(ensured.messages);
        return { messages: ensured.messages };
    } catch (cause) {
        return { error: cause instanceof Error ? cause.message : String(cause) };
    }
}
