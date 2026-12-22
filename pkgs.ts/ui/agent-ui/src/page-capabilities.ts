// page-capabilities.ts —— 页面侧最小能力注册表（Capability 层；批 21 / u46）。
//
// 选型研究（diy-research `pkgs.ts/page-control-selection`，2026-12-22）四层里的 Capability：
//   · 形状对齐 WebMCP / gui-agent 的 defineTool：name / description / inputSchema /
//     annotations{readOnlyHint, destructiveHint} / execute；
//   · 不依赖 `document.modelContext`（浏览器原生 WebMCP 还在变）：页面自己注册自己的业务能力；
//   · confirm 闸门：非只读能力默认要用户确认（页面桥执行前在页面上弹确认，取消 → denied）。

export interface CapabilityAnnotations {
    /** 只读（不改页面 / 数据）：不需要用户确认 */
    readOnlyHint?: boolean;
    /** 有破坏性（删数据 / 不可撤销） */
    destructiveHint?: boolean;
}

export interface PageCapabilityDefinition {
    /** 能力名（namespace 风格，如 `diy2.open-settings`）；页面内唯一 */
    name: string;
    /** 一句话说清「做什么 / 什么时候用」（模型据此决定调不调） */
    description: string;
    /** 输入 JSON Schema（给模型看；调用时 input 按原样传给 execute） */
    inputSchema?: Record<string, unknown>;
    annotations?: CapabilityAnnotations;
    /** 覆盖缺省闸门：true = 一定确认；false = 不确认（缺省 = 非 readOnlyHint 要确认） */
    confirm?: boolean;
    execute: (input: unknown) => unknown | Promise<unknown>;
}

export interface PageCapabilitySummary {
    name: string;
    description: string;
    inputSchema?: Record<string, unknown>;
    annotations: CapabilityAnnotations;
    needsConfirm: boolean;
}

export type CapabilityCallStatus = 'ok' | 'confirm-required' | 'denied' | 'error';

export interface CapabilityCallResult {
    status: CapabilityCallStatus;
    name: string;
    result?: unknown;
    /** confirm-required：给用户 / 模型看的一句确认文案 */
    prompt?: string;
    error?: string;
}

export interface CapabilityCallOptions {
    /** 用户已确认（页面弹确认框点了确定后重入） */
    confirmed?: boolean;
}

export interface CapabilityRegistry {
    register(definition: PageCapabilityDefinition): void;
    list(): PageCapabilitySummary[];
    /** 这条能力要不要用户确认 */
    needsConfirm(definition: PageCapabilityDefinition): boolean;
    call(name: string, input?: unknown, options?: CapabilityCallOptions): Promise<CapabilityCallResult>;
}

const CAPABILITY_NAME = /^[a-z][a-z0-9]*([._:-][a-z0-9]+)*$/i;

function assertDefinition(definition: PageCapabilityDefinition): void {
    if (!CAPABILITY_NAME.test(definition.name)) {
        throw new Error(`页面能力名不合法：${definition.name}（字母数字，可用 . _ : - 分段）`);
    }
    if (definition.description.trim() === '') {
        throw new Error(`页面能力 ${definition.name} 缺 description`);
    }
}

/** 定义一个页面能力（校验名字 / 说明；形状对齐 WebMCP 的 defineTool） */
export function defineTool(definition: PageCapabilityDefinition): PageCapabilityDefinition {
    assertDefinition(definition);
    return definition;
}

function needsConfirm(definition: PageCapabilityDefinition): boolean {
    return definition.confirm ?? definition.annotations?.readOnlyHint !== true;
}

function summarize(definition: PageCapabilityDefinition): PageCapabilitySummary {
    const annotations = definition.annotations ?? {};
    return {
        name: definition.name,
        description: definition.description,
        ...(definition.inputSchema === undefined ? {} : { inputSchema: definition.inputSchema }),
        annotations: {
            ...(annotations.readOnlyHint === undefined ? {} : { readOnlyHint: annotations.readOnlyHint }),
            ...(annotations.destructiveHint === undefined ? {} : { destructiveHint: annotations.destructiveHint }),
        },
        needsConfirm: needsConfirm(definition),
    };
}

/** 造一个页面能力注册表（每个页面桥一份；同名能力后注册的覆盖先注册的） */
export function createCapabilityRegistry(): CapabilityRegistry {
    const entries = new Map<string, PageCapabilityDefinition>();

    return {
        register(definition) {
            assertDefinition(definition);
            entries.set(definition.name, definition);
        },
        list() {
            return [...entries.values()].map(summarize);
        },
        needsConfirm,
        async call(name, input, options = {}) {
            const definition = entries.get(name);
            if (definition === undefined) {
                return { status: 'error', name, error: `没有叫「${name}」的页面能力（先看能力清单）` };
            }
            if (needsConfirm(definition) && options.confirmed !== true) {
                return {
                    status: 'confirm-required',
                    name,
                    prompt: `页面能力「${name}」将执行：${definition.description}。确认执行吗？`,
                };
            }
            try {
                const result = await definition.execute(input);
                return { status: 'ok', name, result };
            } catch (error) {
                return { status: 'error', name, error: error instanceof Error ? error.message : String(error) };
            }
        },
    };
}
