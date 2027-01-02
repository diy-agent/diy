// CompactConfigView.tsx —— 「设置 → 压缩」页（Work #350：4 字段）。
//
// 口径：
//   · strategy：recall（找回记忆，缺省）｜ summary（摘要）—— 自动压缩用；手动面板三选一。
//   · keepTurns：压缩后保留最近几轮（0 = 压到头）；自动 / 手动同一参数。
//   · ceilingRatio：水位触发比例（used ≥ 窗口预算 × 它 → 触发）。
//   · cacheTtlFallbackMs：缓存 TTL 兜底（无历史数据时，默认 24 小时）。
//   · 未填 / 「恢复缺省」= 该项回缺省；保存时只写跟缺省不同的字段（<home>/bot/compact/compact.yaml）。

import { diy, pageOwner, useDraftForm } from '@diy-agent/entity-chat';
import * as React from 'react';

type CompactConfig = Awaited<ReturnType<NonNullable<typeof diy.compactConfig>['get']>>;

type Edit = {
    strategy: string;
    keepTurns: string;
    ceilingRatio: string;
    cacheHours: string;
};

const EMPTY: Edit = { strategy: 'recall', keepTurns: '', ceilingRatio: '', cacheHours: '' };

function formatHours(ms: number): string {
    return String(Math.round((ms / 3_600_000) * 100) / 100);
}

function toEdit(c: CompactConfig): Edit {
    return {
        strategy: c.strategy,
        keepTurns: String(c.keepTurns),
        ceilingRatio: String(c.ceilingRatio),
        cacheHours: formatHours(c.cacheTtlFallbackMs),
    };
}

function num(raw: string): number | null {
    const t = raw.trim();
    return t === '' ? null : Number(t);
}

export function CompactConfigView() {
    const [server, setServer] = React.useState<Edit>(EMPTY);
    const [loaded, setLoaded] = React.useState(false);
    const [note, setNote] = React.useState<string | undefined>();
    const [busy, setBusy] = React.useState(false);
    const form = useDraftForm(pageOwner('compact'), 'compact', server);

    const applyBack = (back: CompactConfig): void => {
        setServer(toEdit(back));
    };

    React.useEffect(() => {
        let alive = true;
        const api = diy.compactConfig;
        if (api === undefined) {
            setLoaded(true);
            return;
        }
        void api
            .get()
            .then((back) => {
                if (alive) applyBack(back);
            })
            .catch(() => {
                /* 老服务端没有这一组：保持空，保存时会把原因说出来 */
            })
            .finally(() => {
                if (alive) setLoaded(true);
            });
        return () => {
            alive = false;
        };
    }, []);

    const save = (patch: Record<string, unknown>, submitted: Edit, reset = false): void => {
        const api = diy.compactConfig;
        if (api === undefined) {
            setNote('这个服务端没有压缩配置接口（旧版本）');
            return;
        }
        setBusy(true);
        setNote(undefined);
        void api.save(patch as never).then(
            (back) => {
                applyBack(back);
                form.clearIfMatches(submitted);
                setNote(reset ? '已恢复缺省' : '已保存');
                setBusy(false);
            },
            (error: unknown) => {
                setNote(error instanceof Error ? error.message : String(error));
                setBusy(false);
            },
        );
    };

    const patchOf = (e: Edit): Record<string, unknown> => ({
        strategy: e.strategy,
        keepTurns: num(e.keepTurns),
        ceilingRatio: num(e.ceilingRatio),
        ...(num(e.cacheHours) === null ? { cacheTtlFallbackMs: null } : { cacheTtlFallbackMs: Math.round(num(e.cacheHours)! * 3_600_000) }),
    });

    const RESET_PATCH: Record<string, unknown> = {
        strategy: null,
        keepTurns: null,
        ceilingRatio: null,
        cacheTtlFallbackMs: null,
    };

    const inputClass =
        'ml-auto w-32 rounded border border-border bg-background px-1.5 py-1 tabular-nums outline-none focus:border-ring';

    return (
        <div className="h-full min-h-0 overflow-auto p-4">
            <div className="max-w-xl space-y-3">
                <div>
                    <h2 className="text-sm font-semibold text-foreground">压缩</h2>
                    <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                        未填 = 缺省；保存只写跟缺省不同的字段。落盘 <code className="font-mono">bot/compact/compact.yaml</code>。
                    </p>
                </div>

                <div className="space-y-3 rounded-lg border border-border bg-card p-3">
                    <label className="flex items-center gap-2 text-xs">
                        <span className="shrink-0 text-muted-foreground">自动压缩方式</span>
                        <select
                            value={form.value.strategy}
                            disabled={!loaded || busy}
                            onChange={(event) => form.update({ strategy: event.target.value })}
                            className="ml-auto rounded border border-border bg-background px-1.5 py-1 outline-none focus:border-ring"
                        >
                            <option value="recall">找回记忆（缺省）</option>
                            <option value="summary">摘要</option>
                        </select>
                    </label>
                    <p className="text-xs leading-relaxed text-muted-foreground">
                        自动触发（水位 / 缓存 TTL / 命中率降幅 / 前缀变·换模型 / 超窗）时用哪种方式压；手动面板的
                        找回记忆 / 摘要 / 清零各自选，参数相同。
                    </p>

                    <div className="border-t border-border pt-3">
                        <label className="flex items-center gap-2 text-xs">
                            <span className="shrink-0 text-muted-foreground">保留最近轮数</span>
                            <input
                                value={form.value.keepTurns}
                                disabled={!loaded || busy}
                                onChange={(event) =>
                                    form.update({ keepTurns: event.target.value.replace(/[^0-9]/g, '') })
                                }
                                placeholder="0"
                                inputMode="numeric"
                                className={inputClass}
                            />
                        </label>
                        <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">
                            压缩后保留最近几轮（0 = 压到头）。自动与手动都用它；默认 0。
                        </p>
                    </div>

                    <div className="border-t border-border pt-3">
                        <label className="flex items-center gap-2 text-xs">
                            <span className="shrink-0 text-muted-foreground">水位触发比例</span>
                            <input
                                value={form.value.ceilingRatio}
                                disabled={!loaded || busy}
                                onChange={(event) =>
                                    form.update({
                                        ceilingRatio: event.target.value
                                            .replace(/[^0-9.]/g, '')
                                            .replace(/(\..*)\./g, '$1'),
                                    })
                                }
                                placeholder="0.90"
                                inputMode="decimal"
                                className={inputClass}
                            />
                        </label>
                        <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">
                            上下文用量 ≥ 窗口预算 × 这个比例就触发（默认 0.90；范围 0~1）。
                        </p>
                    </div>

                    <div className="border-t border-border pt-3">
                        <label className="flex items-center gap-2 text-xs">
                            <span className="shrink-0 text-muted-foreground">缓存 TTL 兜底</span>
                            <input
                                value={form.value.cacheHours}
                                disabled={!loaded || busy}
                                onChange={(event) =>
                                    form.update({
                                        cacheHours: event.target.value
                                            .replace(/[^0-9.]/g, '')
                                            .replace(/(\..*)\./g, '$1'),
                                    })
                                }
                                placeholder="24"
                                inputMode="decimal"
                                className="ml-auto w-20 rounded border border-border bg-background px-1.5 py-1 tabular-nums outline-none focus:border-ring"
                            />
                            <span className="text-muted-foreground">小时</span>
                        </label>
                        <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">
                            无历史数据（或样本不足）时的缓存 TTL 兜底，默认 24 小时（合法 1 分钟 ~ 7 天）。
                        </p>
                    </div>

                    <div className="flex items-center gap-1.5 border-t border-border pt-3">
                        <button
                            type="button"
                            disabled={!loaded || busy}
                            onClick={() => save(patchOf(form.value), form.value)}
                            className="rounded border border-border px-2 py-1 text-xs hover:bg-muted disabled:opacity-50"
                        >
                            保存
                        </button>
                        <button
                            type="button"
                            disabled={!loaded || busy}
                            onClick={() => save(RESET_PATCH, form.value, true)}
                            className="rounded border border-border px-2 py-1 text-xs text-muted-foreground hover:bg-muted disabled:opacity-50"
                        >
                            恢复缺省
                        </button>
                    </div>
                    {note === undefined ? null : <p className="text-xs text-muted-foreground">{note}</p>}
                </div>
            </div>
        </div>
    );
}
