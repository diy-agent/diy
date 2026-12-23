// semantic.tsx —— workbench 语义树（Semantic UI Tree）：在现有 page / area / view 骨架上
// 叠加一层**面向 Agent 的业务语义**。
//
// 设计原则（2026-12-23 讨论收敛）：
//   1. 只读发现层：语义节点描述「这一页有哪些业务区域 / 表单 / 列表 / 条目 / 动作」，
//      不提供第二套执行 API —— 节点里的 `target` 是真实控件的 `data-agent-id`，
//      执行仍然走页面桥的真实点击 / 输入（和人类同一入口）。
//   2. 语义树不等于 DOM 树：page → area → view 骨架由工作台模板自动派生；
//      view 内部再通过 `useSemanticView(...)` 声明领域化的 form / list / item / action。
//   3. 渐进发现：骨架始终在（页面 → 区域 → 视图），view 的业务节点按需展开。

import { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';

import type { WbApi } from './AreaHost';
import type { ViewDef } from './model';

export type SemanticKind = 'page' | 'area' | 'view' | 'region' | 'form' | 'list' | 'item' | 'action';

/** 语义动作：只引用真实控件（data-agent-id），不携带回调 / 闭包 */
export interface SemanticAction {
    title: string;
    /** 真实控件的 data-agent-id —— agent 用 act_page 点击它 */
    target: string;
    hint?: string;
    disabled?: boolean;
}

/** 语义字段：当前值只读展示 + 指向可编辑控件的 data-agent-id（缺 = 只读） */
export interface SemanticField {
    label: string;
    value?: string;
    /** 对应控件的 data-agent-id；不给 = 只读展示 */
    target?: string;
    editable?: boolean;
}

export interface SemanticNode {
    kind: SemanticKind;
    /** 语义 id（作用域内唯一；缺省由 path 推导） */
    id?: string;
    title: string;
    /** 领域身份（如 settings.flow / flow.steps），方便 agent 按领域识别而非按文案 */
    domain?: string;
    summary?: string;
    fields?: SemanticField[];
    items?: SemanticNode[];
    actions?: SemanticAction[];
    children?: SemanticNode[];
    state?: Record<string, string | number | boolean | undefined>;
}

/** 进入语义树后的快照（Workbench 渲染时持续更新，module 级供页面桥读取） */
let currentSemanticTree: SemanticNode | null = null;

export function readSemanticSnapshot(): SemanticNode | null {
    return currentSemanticTree;
}

interface RegistryEntry {
    key: string;
    nodes: SemanticNode[];
}

interface SemanticRegistry {
    register(viewId: string, key: string, nodes: SemanticNode[]): void;
    unregister(viewId: string): void;
}

const RegistryCtx = createContext<SemanticRegistry | null>(null);
const ViewIdCtx = createContext<string | null>(null);

export function ViewSemanticScope({ viewId, children }: { viewId: string; children: ReactNode }) {
    return <ViewIdCtx.Provider value={viewId}>{children}</ViewIdCtx.Provider>;
}

/**
 * view 内声明业务语义（form / list / item / action…）。
 *
 * 在 view 组件顶层调用即可；内容随渲染更新（按 JSON 去重，不会造成循环渲染）。
 * 节点里的 target 写真实控件上的 `data-agent-id`。
 */
export function useSemanticView(declaration: SemanticNode | SemanticNode[] | null | undefined): void {
    const registry = useContext(RegistryCtx);
    const viewId = useContext(ViewIdCtx);
    const nodes = useMemo<SemanticNode[]>(
        () =>
            declaration === null || declaration === undefined
                ? []
                : Array.isArray(declaration)
                  ? declaration
                  : [declaration],
        [declaration],
    );
    const key = JSON.stringify(nodes);
    const latest = useRef(nodes);
    latest.current = nodes;

    useEffect(() => {
        if (registry === null || viewId === null) return undefined;
        registry.register(viewId, key, latest.current);
        return undefined;
    }, [registry, viewId, key]);

    useEffect(() => {
        if (registry === null || viewId === null) return undefined;
        registry.register(viewId, key, latest.current);
        return () => {
            registry.unregister(viewId);
        };
    }, [registry, viewId]);
}

/**
 * 语义树宿主：持有各 view 注册的业务节点，拼出完整语义树并更新 module 级快照。
 * 包在 Workbench 内层（页面骨架之外）。
 */
export function SemanticTreeHost({
    api,
    views,
    children,
}: {
    api: WbApi;
    views: readonly ViewDef[];
    children: ReactNode;
}) {
    const [entries, setEntries] = useState<Record<string, RegistryEntry>>({});
    const registry = useMemo<SemanticRegistry>(
        () => ({
            register(viewId, key, nodes) {
                setEntries((prev) => {
                    if (prev[viewId]?.key === key) return prev;
                    return { ...prev, [viewId]: { key, nodes } };
                });
            },
            unregister(viewId) {
                setEntries((prev) => {
                    if (!(viewId in prev)) return prev;
                    const next = { ...prev };
                    delete next[viewId];
                    return next;
                });
            },
        }),
        [],
    );
    const tree = useMemo(() => buildSemanticTree(api, views, entries), [api, views, entries]);
    useEffect(() => {
        currentSemanticTree = tree;
        return () => {
            currentSemanticTree = null;
        };
    }, [tree]);
    return <RegistryCtx.Provider value={registry}>{children}</RegistryCtx.Provider>;
}

/** 由工作台骨架（page → area → view）+ view 注册的业务节点拼成语义树 */
export function buildSemanticTree(
    api: WbApi,
    _views: readonly ViewDef[],
    entries: Record<string, RegistryEntry>,
): SemanticNode {
    const page = api.page;
    const areaNodes: SemanticNode[] = page.areas.map((def) => {
        const areaViews = api.viewsOf(def.id);
        const active = api.activeOf(def.id);
        const open = api.isOpen(def.id);
        return {
            kind: 'area',
            id: def.id,
            title: def.title,
            domain: `workbench.${page.type}.${def.id}`,
            state: {
                slot: def.slot,
                open,
                mode: api.modeOf(def.id),
                active: active ?? '',
                maximized: api.maximized === def.id,
                ...(areaViews.length > 1 ? { viewCount: areaViews.length } : {}),
            },
            children: areaViews.map((view) => ({
                kind: 'view',
                id: view.id,
                title: view.title,
                domain: `workbench.${page.type}.${def.id}.${view.id}`,
                state: { active: view.id === active, open },
                children: entries[view.id]?.nodes ?? [],
            })),
        };
    });
    return {
        kind: 'page',
        id: page.type,
        title: page.title,
        domain: `workbench.${page.type}`,
        summary: `${areaNodes.length} 个区域`,
        children: areaNodes,
    };
}
