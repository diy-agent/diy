// dom-incidents.ts —— DOM 干扰事件的分流、聚合与限频提示（2026-12-23）。
//
// 用户口径（2026-12-23）：
//   · 确认是外部干扰（非 app 问题）→ 必须显式归因给用户，别让人以为是 diy2 坏了；
//     障碍性（反复触发 / 可感知）直接 banner；非障碍（单次自愈）走低打扰角标，不打断。
//   · 来源不明 → 不给用户下结论，走 OTel 日志 + monitor 指标（归因标签分开，不混进 app 错误率）。
//   · 同类问题不能刷屏：按 signature 聚合、同类只提示一次（TTL 30 分钟）、全局同一时刻
//     只显示 1 条 banner，其余排队（「还有 N 类」），关闭后不下一条立刻弹（队列逐条放）。
//
// 可测性：时钟 / 遥测出口都可注入；纯函数上界不多，状态集中在这一个模块。

import {
    classifyDomIncident,
    collectDomEvidence,
    domIncidentSignature,
    evidenceToJSON,
    type DomEvidence,
    type DomIncidentAttribution,
    type DomIncidentSeverity,
    type DomIncidentSource,
} from './dom-forensics';

/** 同一个 signature 在多久内重复出现算「反复 / 障碍性」 */
export const REPEAT_WINDOW_MS = 5_000;
/** 同一个 signature 的归因提示冷却（同类 1 次 / 30 分钟，重刷页面不算重弹） */
export const NOTICE_TTL_MS = 30 * 60 * 1000;

/** 上报给服务端的遥测载荷（与 protocol `telemetry.domIncident` 入参一致） */
export interface DomIncidentTelemetry {
    readonly signature: string;
    readonly attribution: DomIncidentAttribution;
    readonly source: DomIncidentSource;
    readonly severity: DomIncidentSeverity;
    readonly occurrences: number;
    readonly message: string;
    readonly stack?: string;
    readonly componentStack?: string;
    readonly evidence: Record<string, unknown>;
}

export interface DomIncident {
    readonly signature: string;
    readonly at: number;
    readonly source: DomIncidentSource;
    readonly severity: DomIncidentSeverity;
    readonly attribution: DomIncidentAttribution;
    readonly occurrences: number;
    readonly message: string;
    readonly stack?: string;
    readonly evidence: DomEvidence;
    readonly componentStack?: string;
}

/** React 组件订阅的快照（useSyncExternalStore 要求同一状态返回同一个引用） */
export interface DomIncidentView {
    /** 当前显示的障碍性归因 banner（全局同一时刻最多一条） */
    readonly banner: DomIncident | null;
    /** 排队中的其它类异常数（「还有 N 类」） */
    readonly queued: number;
    /** 已确认外部干扰的累计事件数（角标数字；含非障碍） */
    readonly externalCount: number;
    /** 最近一条外部干扰（角标展开时看证据） */
    readonly lastExternal: DomIncident | null;
}

type TelemetrySink = (payload: DomIncidentTelemetry) => void;

let sink: TelemetrySink = () => undefined;
const listeners = new Set<() => void>();
let occurrences = new Map<string, number[]>();
let announced = new Map<string, number>();
let bannerQueue: DomIncident[] = [];
let externalCount = 0;
let lastExternal: DomIncident | null = null;

let view: DomIncidentView = { banner: null, queued: 0, externalCount: 0, lastExternal: null };

function refreshView(): void {
    view = {
        banner: bannerQueue[0] ?? null,
        queued: Math.max(0, bannerQueue.length - 1),
        externalCount,
        lastExternal,
    };
    for (const listener of listeners) {
        try {
            listener();
        } catch {
            // 监听者抛错不该反向弄坏上报路径
        }
    }
}

/** 注入遥测出口（main.tsx 接到 diy2 RPC；单测接断言用） */
export function configureDomIncidentTelemetry(next: TelemetrySink): void {
    sink = next;
}

export function subscribeDomIncidents(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
}

export function getDomIncidentView(): DomIncidentView {
    return view;
}

/** 同类提示是否该弹（首次 / 超过冷却期才弹；纯函数便于钉住） */
export function shouldAnnounceDomIncident(
    signature: string,
    history: ReadonlyMap<string, number>,
    now: number,
): boolean {
    const last = history.get(signature);
    return last === undefined || now - last >= NOTICE_TTL_MS;
}

function truncate(text: string, max: number): string {
    return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/** 关掉当前 banner（界面点「知道了」）；队列里下一条补位 */
export function dismissDomIncidentBanner(): void {
    if (bannerQueue.length === 0) return;
    bannerQueue = bannerQueue.slice(1);
    refreshView();
}

/**
 * 记一条 DOM 干扰事件：取证 → 判定分级 → 归因 / 提示 / 遥测。
 *
 * 返回这一条（已记录）的 incident，方便调用方 / 单测核对。
 */
export function reportDomIncident(input: {
    error: unknown;
    componentStack?: string | undefined;
    evidence?: DomEvidence | undefined;
    now?: number | undefined;
}): DomIncident {
    const now = input.now ?? Date.now();
    const evidence = input.evidence ?? collectDomEvidence();
    const signature = domIncidentSignature(input.error);

    // 同一类签名在窗口内的次数（窗口外的老时间戳剔掉）
    const stamps = (occurrences.get(signature) ?? []).filter((at) => now - at <= REPEAT_WINDOW_MS);
    stamps.push(now);
    occurrences.set(signature, stamps);

    const classification = classifyDomIncident({ error: input.error, evidence, occurrencesInWindow: stamps.length });
    const message = truncate(
        input.error instanceof Error ? input.error.message : String(input.error),
        300,
    );
    const rawStack = input.error instanceof Error ? input.error.stack : undefined;
    const stack = rawStack === undefined || rawStack === '' ? undefined : truncate(rawStack, 2000);
    const componentStack =
        input.componentStack === undefined ? undefined : truncate(input.componentStack, 1200);
    const incident: DomIncident = {
        signature,
        at: now,
        source: classification.source,
        severity: classification.severity,
        attribution: classification.attribution,
        occurrences: stamps.length,
        message,
        ...(stack === undefined ? {} : { stack }),
        evidence,
        ...(componentStack === undefined ? {} : { componentStack }),
    };

    // 遥测（所有类型都报，归因标签分开——外部干扰不混进 app 错误率）
    const payload: DomIncidentTelemetry = {
        signature: incident.signature,
        attribution: incident.attribution,
        source: incident.source,
        severity: incident.severity,
        occurrences: incident.occurrences,
        message,
        ...(stack === undefined ? {} : { stack }),
        ...(componentStack === undefined ? {} : { componentStack }),
        evidence: evidenceToJSON(evidence),
    };
    try {
        sink(payload);
    } catch {
        // 上报出口失败不影响页面 / 提示
    }

    if (classification.kind === 'dom-mismatch' && classification.attribution === 'external_interference') {
        externalCount += 1;
        lastExternal = incident;
        if (classification.severity === 'blocking') {
            const alreadyQueued = bannerQueue.some((item) => item.signature === signature);
            if (!alreadyQueued && shouldAnnounceDomIncident(signature, announced, now)) {
                announced.set(signature, now);
                bannerQueue = [...bannerQueue, incident];
            }
        }
    }
    refreshView();
    return incident;
}

/** 单测用：把模块级状态清回干净 */
export function resetDomIncidentsForTest(): void {
    sink = () => undefined;
    listeners.clear();
    occurrences = new Map();
    announced = new Map();
    bannerQueue = [];
    externalCount = 0;
    lastExternal = null;
    refreshView();
}
