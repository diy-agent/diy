// ChaosPanel —— 设置页「故障注入」那一段的界面（2026-12-21 起 prod 也渲染）。
//
// 目的只有一个：**不离开这个窗口**就能验「重试」这条链路。
// 点一条预设 → 去任意房间发一句话 → 轮次底行会出现琥珀色的「第 1/5 次重试 · 上游服务端错误 · 2s 后」。
//
// 三条形态上的决定：
//
//   ① 预设是**按钮**，不是输入框。人来这里的目的不是学剧本语法，是「造一个特定的故障看产品怎么反应」，
//      所以每条预设自带「该观察什么」。手写输入留一个小框给要精细调的人（常见于加次数 / 换状态码）。
//   ② **命中次数必须显眼**。它是「注入真的生效了吗」的唯一证据 —— 没有它，人会对着一个没生效的
//      注入怀疑产品坏了（dev 仓那版独立代理踩过这个坑，面板上专门加了这一栏）。
//   ③ 生效中要有**明确的退出**（「关掉注入」）。dev 仓那版带 TTL / maxHits 自动失效正是防这个：
//      「开了忘了关，然后以为产品坏了」。

import * as React from 'react';
import { AlertTriangle, Zap } from 'lucide-react';

import { Button, Input } from '@diy-agent/ui-shadcn';

import { devChaos, type ChaosPreset, type ChaosState } from '../devChaos';

function errorOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/** 命中次数 → 一句话（0 时要明说「还没生效」，别让人以为按钮没反应） */
function hitsText(state: ChaosState): string {
    if (!state.enabled) return '注入已关（纯转发）';
    return state.hits === 0
        ? '注入已开，但还没有请求命中 —— 去任意房间发一句话'
        : `已命中 ${String(state.hits)} 次`;
}

export function ChaosPanel() {
    const [state, setState] = React.useState<ChaosState | undefined>(undefined);
    const [presets, setPresets] = React.useState<readonly ChaosPreset[]>([]);
    const [manual, setManual] = React.useState('');
    const [busy, setBusy] = React.useState(false);
    const [error, setError] = React.useState<string | undefined>(undefined);

    const reload = React.useCallback(() => {
        devChaos
            .state()
            .then(setState)
            .catch((cause: unknown) => setError(errorOf(cause)));
    }, []);

    React.useEffect(() => {
        reload();
        devChaos
            .presets()
            .then(setPresets)
            .catch((cause: unknown) => setError(errorOf(cause)));
    }, [reload]);

    /** 所有写动作走同一条：置忙 → 调 → 用回包直接替换（不再多问一次 state） */
    const run = (action: () => Promise<unknown>): void => {
        setBusy(true);
        setError(undefined);
        action()
            .then(() => reload())
            .catch((cause: unknown) => setError(errorOf(cause)))
            .finally(() => setBusy(false));
    };

    return (
        <div className="flex min-h-0 flex-col gap-3 overflow-y-auto p-4 text-sm">
            <div className="flex items-center gap-2">
                <Zap className="size-4 text-amber-500" aria-hidden="true" />
                <h3 className="font-medium">故障注入</h3>
                <span className="text-xs text-muted-foreground">
                    prod 也可用 —— 模型请求故障（验重试）+ 上下文/缓存混沌（呈现策略切换 / 不可控换段 / 未检出破坏）
                </span>
            </div>

            {/* 状态条：生效中 / 命中次数 / 最近一次触发。这是「注入真的生效了吗」的唯一证据 */}
            <div className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                    <span className={state?.enabled === true ? 'text-amber-500' : 'text-muted-foreground'}>
                        {state === undefined ? '读状态中…' : hitsText(state)}
                    </span>
                    {state?.last !== undefined && (
                        <span className="truncate text-muted-foreground">
                            最近一次 {new Date(state.last.at).toLocaleTimeString()} · {state.last.fault} · {state.last.path}
                        </span>
                    )}
                    {state?.enabled === true && (
                        <Button
                            variant="outline"
                            size="xs"
                            className="ml-auto"
                            disabled={busy}
                            onClick={() => run(() => devChaos.off())}
                        >
                            关掉注入
                        </Button>
                    )}
                </div>
                {state !== undefined && state.description.length > 0 && (
                    <ul className="mt-1 space-y-0.5 text-muted-foreground">
                        {state.description.map((line) => (
                            <li key={line}>{line}</li>
                        ))}
                    </ul>
                )}
            </div>

            {error !== undefined && (
                <p className="flex items-start gap-1.5 text-xs text-destructive">
                    <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
                    {error}
                </p>
            )}

            {/* 预设：一条 = 一次 apply。文案与「该观察什么」都由服务端给 */}
            <div className="grid gap-2">
                {presets.map((preset) => (
                    <div key={preset.id} className="rounded-md border border-border px-3 py-2">
                        <div className="flex items-center gap-2">
                            <span className="font-medium">{preset.label}</span>
                            <code className="rounded bg-muted px-1.5 py-px font-mono text-xs text-muted-foreground">
                                {preset.faults.join(',')}
                            </code>
                            <Button
                                variant="outline"
                                size="xs"
                                className="ml-auto"
                                disabled={busy}
                                onClick={() => run(() => devChaos.apply(preset.faults))}
                            >
                                用这个
                            </Button>
                        </div>
                        <p className="mt-1 text-xs text-muted-foreground">{preset.note}</p>
                    </div>
                ))}
            </div>

            {/* 手写剧本：给要精细调的人（加次数、换状态码）。解析与命令行同一套 */}
            <div className="flex items-center gap-2">
                <Input
                    value={manual}
                    placeholder="自定义剧本（逗号分隔）：status=503,ctx:uncontrolled"
                    className="h-8 text-xs"
                    onChange={(event) => setManual(event.target.value)}
                />
                <Button
                    variant="outline"
                    size="xs"
                    disabled={busy || manual.trim() === ''}
                    onClick={() => run(() => devChaos.apply(manual.split(',').map((line) => line.trim())))}
                >
                    应用
                </Button>
            </div>
        </div>
    );
}
