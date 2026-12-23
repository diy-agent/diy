// DomInterferenceNotice.tsx —— 「这不是 diy2 的问题」的归因提示（2026-12-23）。
//
// 两种强度，数据都来自 lib/dom-incidents（单一聚合 / 限频就在那边）：
//   · 障碍性 banner（确认外部干扰 + 反复触发）：顶部居中、非模态、可关闭；写明
//     「不是 diy2 的问题——浏览器翻译/扩展改写了页面」，给证据与操作步骤；
//   · 非障碍角标（确认外部干扰 + 单次自愈）：左下角一颗小徽标「检测到外部干扰 ×N · 查看」，
//     点开看证据；不打断当前操作。
//
// 纪律：这里只展示已经判定为 external_interference 的事件；来源不明的（unknown）**不提示用户**，
// 只在 OTel / 指标里（见 lib/dom-incidents.ts）。

import { ChevronDown, ChevronUp, RefreshCw, ShieldAlert } from 'lucide-react';
import { useCallback, useState, useSyncExternalStore } from 'react';

import { Button } from '@diy-agent/ui-shadcn';

import { evidenceToJSON, type DomEvidence } from './dom-forensics';
import {
    dismissDomIncidentBanner,
    getDomIncidentView,
    subscribeDomIncidents,
    type DomIncident,
} from './dom-incidents';

function sourceTitle(source: DomIncident['source']): string {
    if (source === 'translate') return '浏览器网页翻译';
    if (source === 'extension') return '浏览器扩展';
    return '第三方脚本';
}

function sourceAction(source: DomIncident['source']): string {
    if (source === 'translate') return '在浏览器里关闭本页翻译（地址栏翻译图标 → 不翻译此网站）后刷新。';
    if (source === 'extension') return '在扩展管理页暂停最近安装的 AI 助手 / 翻译 / 语法检查类扩展后刷新。';
    return '关闭可能的浏览器翻译或第三方扩展后刷新。';
}

function evidenceLines(evidence: DomEvidence): string[] {
    const lines = [...evidence.translate.signals, ...evidence.extension.signals];
    const mutations = evidence.mutations.map(
        (hit) => `mutation: ${hit.kind} <${hit.tag}> ${hit.detail === '' ? '' : `[${hit.detail}]`}`,
    );
    return [...lines, ...mutations];
}

function copyText(text: string): void {
    try {
        void navigator.clipboard?.writeText(text);
    } catch {
        // 剪贴板不可用：不影响提示本身（用户可手动展开看证据）
    }
}

/** 顶部非模态归因 banner（障碍性；全局同一时刻最多一条） */
export function DomInterferenceBanner({ incident, queued }: { incident: DomIncident; queued: number }) {
    const [open, setOpen] = useState(false);
    const lines = evidenceLines(incident.evidence);
    return (
        <div className="pointer-events-none fixed inset-x-0 top-3 z-50 flex justify-center px-3">
            <div
                data-dom-interference-banner
                role="status"
                className="pointer-events-auto w-full max-w-xl rounded-lg border border-amber-500/40 bg-popover p-3 text-sm text-foreground shadow-xl"
            >
                <div className="flex items-start gap-2">
                <ShieldAlert className="mt-0.5 size-4 shrink-0 text-amber-500" aria-hidden="true" />
                <div className="min-w-0 flex-1">
                    <div className="font-medium">
                        页面异常不是 diy2 的问题：检测到{sourceTitle(incident.source)}改写了页面
                    </div>
                    <div className="mt-1 text-xs text-muted-foreground">
                        {sourceAction(incident.source)}
                        {queued > 0 ? ` 另有 ${String(queued)} 类异常待提示。` : ''}
                    </div>
                    {open && (
                        <div className="mt-2 rounded border border-border bg-muted/40 p-2 text-xs">
                            <div className="font-mono break-all text-muted-foreground">{incident.signature}</div>
                            <ul className="mt-1 space-y-0.5">
                                {lines.length === 0 ? (
                                    <li className="text-muted-foreground">未取到细项（已按外部干扰归类）</li>
                                ) : (
                                    lines.map((line) => (
                                        <li key={line} className="break-all">
                                            {line}
                                        </li>
                                    ))
                                )}
                            </ul>
                        </div>
                    )}
                </div>
                <div className="flex shrink-0 items-center gap-1">
                    <Button
                        variant="ghost"
                        size="xs"
                        onClick={() => setOpen((value) => !value)}
                        title={open ? '收起证据' : '查看证据'}
                    >
                        {open ? <ChevronUp className="size-3.5" /> : <ChevronDown className="size-3.5" />}
                        证据
                    </Button>
                    <Button
                        variant="ghost"
                        size="xs"
                        onClick={() =>
                            copyText(JSON.stringify({ incident: incident.signature, ...evidenceToJSON(incident.evidence) }, null, 2))
                        }
                    >
                        复制诊断
                    </Button>
                    <Button variant="outline" size="xs" onClick={() => window.location.reload()}>
                        <RefreshCw className="size-3.5" />
                        重新加载
                    </Button>
                    <Button variant="ghost" size="xs" onClick={() => dismissDomIncidentBanner()}>
                        知道了
                    </Button>
                </div>
                </div>
            </div>
        </div>
    );
}

/** 左下角低打扰角标（非障碍 / 有外部干扰累计时） */
export function DomInterferenceBadge({ incident, count }: { incident: DomIncident; count: number }) {
    const [open, setOpen] = useState(false);
    const lines = evidenceLines(incident.evidence);
    return (
        <div data-dom-interference-badge className="fixed bottom-3 left-3 z-50 max-w-md text-xs">
            <Button variant="outline" size="xs" className="shadow-md" onClick={() => setOpen((value) => !value)}>
                <ShieldAlert className="size-3.5 text-amber-500" aria-hidden="true" />
                检测到外部干扰 ×{count} · 查看
            </Button>
            {open && (
                <div className="mt-1.5 rounded-lg border border-border bg-popover p-2.5 text-foreground shadow-lg">
                    <div className="font-medium">
                        不是 diy2 的问题：{sourceTitle(incident.source)}改写了页面 DOM（已自动恢复）
                    </div>
                    <div className="mt-1 text-muted-foreground">{sourceAction(incident.source)}</div>
                    <div className="mt-1.5 font-mono break-all text-muted-foreground">{incident.signature}</div>
                    {lines.length > 0 && (
                        <ul className="mt-1 space-y-0.5">
                            {lines.map((line) => (
                                <li key={line} className="break-all">
                                    {line}
                                </li>
                            ))}
                        </ul>
                    )}
                    <div className="mt-2 flex items-center gap-1">
                        <Button
                            variant="ghost"
                            size="xs"
                            onClick={() =>
                                copyText(
                                    JSON.stringify(
                                        { incident: incident.signature, ...evidenceToJSON(incident.evidence) },
                                        null,
                                        2,
                                    ),
                                )
                            }
                        >
                            复制诊断
                        </Button>
                        <Button variant="ghost" size="xs" onClick={() => setOpen(false)}>
                            收起
                        </Button>
                    </div>
                </div>
            )}
        </div>
    );
}

/** 全局挂载点（main.tsx 放在 RootErrorBoundary 内、Root 旁） */
export function DomInterferenceNotice() {
    const subscribe = useCallback((listener: () => void) => subscribeDomIncidents(listener), []);
    const snapshot = useCallback(() => getDomIncidentView(), []);
    const view = useSyncExternalStore(subscribe, snapshot, snapshot);
    if (view.banner !== null) {
        return <DomInterferenceBanner incident={view.banner} queued={view.queued} />;
    }
    if (view.lastExternal !== null && view.externalCount > 0) {
        return <DomInterferenceBadge incident={view.lastExternal} count={view.externalCount} />;
    }
    return null;
}
