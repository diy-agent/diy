// CompactConfigView.tsx —— 「设置 → 压缩」这一页（2026-12-10 用户：压缩单独一页）。
//
// 从 ModelConfigView 左栏底部搬出来的：那边是「用哪个模型 / 谁家的账号」，
// 这里是「什么时候把历史折叠掉」—— 两件事的读者与改法不同，挤在一起会互相淹没。
//
// 两个旋钮（2026-12-16 用户：可调保留轮次 + 默认 0）：
//   · **自动压缩的触发线**（token）—— 默认由窗口推算（窗口 − max(10%, 16k)，1M 窗口 ≈ 943k），
//     正常对话摸不到，填 2000 之类就能几轮内看见自动压缩真的跑起来（2026-12-09 用户）；
//   · **默认保留轮次** —— 压缩后保留最近几轮（**默认 0 = 压到头、一条不留**），
//     **自动与手工压缩都按它压**。
// 留空 / 「恢复缺省」= 回到缺省口径（触发线按窗口推算 / 保留轮次 0），**不是关掉压缩**。

import { diy, pageOwner, useDraftForm } from '@diy-agent/entity-chat';
import * as React from 'react';

function formatHours(ms: number): string {
    return String(Math.round((ms / 3_600_000) * 100) / 100);
}

export function CompactConfigView() {
    /** 服务端口径（读出来 / 保存回来的值）；编辑中的输入走草稿合并 */
    const [server, setServer] = React.useState({ trigger: '', keep: '0' });
    const [loaded, setLoaded] = React.useState(false);
    const [note, setNote] = React.useState<string | undefined>();
    const [busy, setBusy] = React.useState(false);
    /** 缓存 TTL 兜底（小时；#321）：服务端口径 ms，输入框写小时 */
    const [cacheHours, setCacheHours] = React.useState('24');
    const [cacheNote, setCacheNote] = React.useState<string | undefined>();
    const [cacheBusy, setCacheBusy] = React.useState(false);
    // 设置页长表单草稿：owner = page:compact；提交成功才清
    const form = useDraftForm(pageOwner('compact'), 'compact', server);
    const value = form.value.trigger;
    const keep = form.value.keep;

    const applyBack = (back: { triggerTokens: number | null; keepTurns: number }): void => {
        setServer({
            trigger: back.triggerTokens === null ? '' : String(back.triggerTokens),
            keep: String(back.keepTurns),
        });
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

    React.useEffect(() => {
        let alive = true;
        const api = diy.cacheConfig;
        if (api === undefined) return;
        void api
            .get()
            .then((back) => {
                if (alive) setCacheHours(formatHours(back.fallbackTtlMs));
            })
            .catch(() => {
                /* 老服务端没有这一组：保持默认 24 */
            });
        return () => {
            alive = false;
        };
    }, []);

    /** 保存缓存 TTL 兜底（null / 非法 = 复位 24h；校验由服务端归一） */
    const saveCache = (hours: number | null): void => {
        const api = diy.cacheConfig;
        if (api === undefined) {
            setCacheNote('这个服务端没有缓存 TTL 配置接口（旧版本）');
            return;
        }
        const fallbackTtlMs = hours === null || !Number.isFinite(hours) ? null : Math.round(hours * 60 * 60_000);
        setCacheBusy(true);
        setCacheNote(undefined);
        void api.save({ fallbackTtlMs }).then(
            (back) => {
                setCacheHours(formatHours(back.fallbackTtlMs));
                setCacheNote(`已保存：兜底 ${formatHours(back.fallbackTtlMs)} 小时`);
                setCacheBusy(false);
            },
            (error: unknown) => {
                setCacheNote(error instanceof Error ? error.message : String(error));
                setCacheBusy(false);
            },
        );
    };

    /** 保存两项（null = 该项恢复缺省：触发线按窗口推算 / 保留轮次 0） */
    const save = (
        triggerTokens: number | null,
        keepTurns: number | null,
        submitted: { trigger: string; keep: string },
    ): void => {
        const api = diy.compactConfig;
        if (api === undefined) {
            setNote('这个服务端没有压缩配置接口（旧版本）');
            return;
        }
        setBusy(true);
        setNote(undefined);
        void api.save({ triggerTokens, keepTurns }).then(
            (back) => {
                applyBack(back);
                form.clearIfMatches(submitted);
                setNote(
                    `已保存：触发线 ${back.triggerTokens === null ? '缺省（按窗口推算）' : `${String(back.triggerTokens)} token`}` +
                        ` · 保留轮次 ${back.keepTurns === 0 ? '0（压到头）' : String(back.keepTurns)}`,
                );
                setBusy(false);
            },
            (error: unknown) => {
                setNote(error instanceof Error ? error.message : String(error));
                setBusy(false);
            },
        );
    };

    const saveBoth = (): void =>
        save(value === '' ? null : Number(value), keep === '' ? null : Number(keep), form.value);

    return (
        <div className="h-full min-h-0 overflow-auto p-4">
            <div className="max-w-xl space-y-3">
                <div>
                    <h2 className="text-sm font-semibold text-foreground">压缩</h2>
                    <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                        什么时候压（触发线）与压到哪（保留轮次）—— 自动压缩与手工压缩用同一套。
                    </p>
                </div>

                <div className="space-y-3 rounded-lg border border-border bg-card p-3">
                    <div>
                        <label className="flex items-center gap-2 text-xs">
                            <span className="shrink-0 text-muted-foreground">触发线</span>
                            <input
                                value={value}
                                disabled={!loaded || busy}
                                onChange={(event) => form.update({ trigger: event.target.value.replace(/[^0-9]/g, '') })}
                                placeholder="缺省（按窗口推算）"
                                inputMode="numeric"
                                className="w-28 rounded border border-border bg-background px-1.5 py-1 tabular-nums outline-none focus:border-ring"
                            />
                            <span className="text-muted-foreground">token</span>
                        </label>
                        <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">
                            会话的输入超过这条线，下一轮开始前先把较早的历史折叠掉。
                            默认按模型窗口推算（窗口 − max(10%, 16k)）；设成小值（如 2000）可以几轮内看到自动压缩真的跑起来；
                            留空 = 按模型窗口推算（默认行为，不是关闭压缩）。
                        </p>
                    </div>
                    <div className="border-t border-border pt-3">
                        <label className="flex items-center gap-2 text-xs">
                            <span className="shrink-0 text-muted-foreground">默认保留轮次</span>
                            <input
                                value={keep}
                                disabled={!loaded || busy}
                                onChange={(event) => form.update({ keep: event.target.value.replace(/[^0-9]/g, '') })}
                                placeholder="0"
                                inputMode="numeric"
                                className="w-28 rounded border border-border bg-background px-1.5 py-1 tabular-nums outline-none focus:border-ring"
                            />
                            <span className="text-muted-foreground">轮</span>
                        </label>
                        <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">
                            压缩后保留最近几轮（自动压缩和手工压缩都按它压）。
                            默认 0 = 压到头（一条不留，压完靠自查指令把状态找回来）；设成 2 就保留最后 2 轮。
                        </p>
                    </div>
                    <div className="border-t border-border pt-3">
                        <label className="flex items-center gap-2 text-xs">
                            <span className="shrink-0 text-muted-foreground">缓存 TTL 兜底（无历史数据时）</span>
                            <input
                                value={cacheHours}
                                disabled={busy || cacheBusy}
                                onChange={(event) =>
                                    setCacheHours(event.target.value.replace(/[^0-9.]/g, '').replace(/(\..*)\./g, '$1'))
                                }
                                placeholder="24"
                                inputMode="decimal"
                                className="w-20 rounded border border-border bg-background px-1.5 py-1 tabular-nums outline-none focus:border-ring"
                            />
                            <span className="text-muted-foreground">小时</span>
                            <button
                                type="button"
                                disabled={busy || cacheBusy}
                                onClick={() => saveCache(cacheHours === '' ? null : Number(cacheHours))}
                                className="ml-auto rounded border border-border px-2 py-1 text-xs hover:bg-muted disabled:opacity-50"
                            >
                                保存
                            </button>
                            <button
                                type="button"
                                disabled={busy || cacheBusy}
                                onClick={() => saveCache(null)}
                                className="rounded border border-border px-2 py-1 text-xs text-muted-foreground hover:bg-muted disabled:opacity-50"
                            >
                                恢复缺省
                            </button>
                        </label>
                        <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">
                            无历史数据（或某 provider 样本不足）时的缓存 TTL 兜底，默认 24 小时；
                            合法范围 1 分钟 ~ 7 天，留空 / 非法 / 越界一律回落 24 小时。
                            只影响兜底估计（含自动压缩触发），不改压缩触发线。
                        </p>
                        {cacheNote === undefined ? null : (
                            <p className="mt-1 text-xs text-muted-foreground">{cacheNote}</p>
                        )}
                    </div>
                    <div className="flex items-center gap-1.5 border-t border-border pt-3">
                        <button
                            type="button"
                            disabled={!loaded || busy}
                            onClick={saveBoth}
                            className="rounded border border-border px-2 py-1 text-xs hover:bg-muted disabled:opacity-50"
                        >
                            保存
                        </button>
                        <button
                            type="button"
                            disabled={!loaded || busy}
                            onClick={() => save(null, null, form.value)}
                            className="rounded border border-border px-2 py-1 text-xs text-muted-foreground hover:bg-muted disabled:opacity-50"
                        >
                            恢复缺省
                        </button>
                    </div>
                    <p className="text-xs leading-relaxed text-muted-foreground">
                        落盘在 <code className="font-mono">compact.json</code>（触发线 / 保留轮次）与{' '}
                        <code className="font-mono">cache.json</code>（缓存 TTL 兜底），重启仍生效。
                    </p>
                    {note === undefined ? null : <p className="text-xs text-muted-foreground">{note}</p>}
                </div>
            </div>
        </div>
    );
}
