// CompactConfigView.tsx —— 「设置 → 压缩」这一页（Work #334 改版：比例一对 + 折叠/截断配置）。
//
// 口径（2027-01-01 晨间共识）：
//   · **triggerTokens 已删**：轮首压缩与轮内护栏统一为 `ceilingRatio`（到多少折）+
//     `foldToRatio`（折到多少）一对比例；
//   · 只折工具输出正文：留头/尾各 `foldHeadChars` / `foldTailChars` 字符，正文 ≥
//     `minCollapsibleChars` 才折；
//   · 单条工具输出上限 `toolOutputMaxBytes` / `toolOutputMaxLines` + 硬顶
//     `toolResultHardLimitBytes`（原 HARD_MAX_TOOL_RESULT_BYTES，改名）；
//   · `strategy`：`fold`（找回记忆，缺省）｜ `recompute`（摘要）；
//   · `keepTurns`：轮间压缩保留最近几轮（默认 0 = 压到头）。
//   留空 / 「恢复缺省」= 该项回到缺省（不是关掉压缩）。
//   落盘：`<home>/bot/compact/compact.yaml`。

import { diy, pageOwner, useDraftForm } from '@diy-agent/entity-chat';
import * as React from 'react';

type CompactConfig = Awaited<ReturnType<NonNullable<typeof diy.compactConfig>['get']>>;
type CompactPatch = Parameters<NonNullable<typeof diy.compactConfig>['save']>[0];

type Edit = {
    strategy: string;
    ceilingRatio: string;
    foldToRatio: string;
    keepTurns: string;
    foldHeadChars: string;
    foldTailChars: string;
    minCollapsibleChars: string;
    toolOutputMaxBytes: string;
    toolOutputMaxLines: string;
    toolResultHardLimitBytes: string;
};

const EMPTY: Edit = {
    strategy: 'fold',
    ceilingRatio: '',
    foldToRatio: '',
    keepTurns: '',
    foldHeadChars: '',
    foldTailChars: '',
    minCollapsibleChars: '',
    toolOutputMaxBytes: '',
    toolOutputMaxLines: '',
    toolResultHardLimitBytes: '',
};

const NUMERIC_KEYS: Array<Exclude<keyof Edit, 'strategy'>> = [
    'ceilingRatio',
    'foldToRatio',
    'keepTurns',
    'foldHeadChars',
    'foldTailChars',
    'minCollapsibleChars',
    'toolOutputMaxBytes',
    'toolOutputMaxLines',
    'toolResultHardLimitBytes',
];

const FIELDS: Array<{
    key: Exclude<keyof Edit, 'strategy'>;
    label: string;
    hint: string;
    placeholder: string;
    /** 运行时尚未消费、只落了配置契约的字段：标「u3/u5 落地后生效」 */
    pending?: string;
}> = [
    {
        key: 'ceilingRatio',
        label: '触发比例 ceilingRatio',
        hint: '总量到 窗口×这个比例 才动手（轮首压缩与轮内护栏同一条线）；缺省 0.90。',
        placeholder: '0.90',
    },
    {
        key: 'foldToRatio',
        label: '折到比例 foldToRatio',
        hint: '一次折到 ≤ 窗口×这个比例（轮内护栏折完的目标）；缺省 0.16；要求 0 < foldToRatio < ceilingRatio ≤ 1。',
        placeholder: '0.16',
    },
    {
        key: 'keepTurns',
        label: '默认保留轮次 keepTurns',
        hint: '轮间压缩后保留最近几轮（自动/手工同口径）；缺省 0 = 压到头。',
        placeholder: '0',
    },
    {
        key: 'foldHeadChars',
        label: '折叠留头字符 foldHeadChars',
        hint: '只折工具输出正文，留前 N 字符；缺省 200。',
        placeholder: '200',
    },
    {
        key: 'foldTailChars',
        label: '折叠留尾字符 foldTailChars',
        hint: '只折工具输出正文，留后 N 字符；缺省 200。',
        placeholder: '200',
    },
    {
        key: 'minCollapsibleChars',
        label: '最少折叠字符 minCollapsibleChars',
        hint: '正文 ≥ 这个字符数才折；缺省 2000。',
        placeholder: '2000',
    },
    {
        key: 'toolOutputMaxBytes',
        label: '单条工具输出上限（字节） toolOutputMaxBytes',
        hint: '工具刚产出、进上下文时的单条预算；缺省 65536（64KB）。',
        placeholder: '65536',
        pending: 'u3',
    },
    {
        key: 'toolOutputMaxLines',
        label: '单条工具输出行数上限 toolOutputMaxLines',
        hint: '单条工具输出的行数上限；缺省 2000。',
        placeholder: '2000',
        pending: 'u3',
    },
    {
        key: 'toolResultHardLimitBytes',
        label: '单条 tool 结果硬顶（字节） toolResultHardLimitBytes',
        hint: '任何裁剪策略都翻不过去的硬顶（原 HARD_MAX_TOOL_RESULT_BYTES → TOOL_RESULT_HARD_LIMIT_BYTES）；缺省 102400（100KB）。',
        placeholder: '102400',
        pending: 'u3',
    },
];

function toEdit(c: CompactConfig): Edit {
    return {
        strategy: c.strategy,
        ceilingRatio: String(c.ceilingRatio),
        foldToRatio: String(c.foldToRatio),
        keepTurns: String(c.keepTurns),
        foldHeadChars: String(c.foldHeadChars),
        foldTailChars: String(c.foldTailChars),
        minCollapsibleChars: String(c.minCollapsibleChars),
        toolOutputMaxBytes: String(c.toolOutputMaxBytes),
        toolOutputMaxLines: String(c.toolOutputMaxLines),
        toolResultHardLimitBytes: String(c.toolResultHardLimitBytes),
    };
}

function toPatch(e: Edit): CompactPatch {
    const patch: Record<string, unknown> = { strategy: e.strategy };
    for (const key of NUMERIC_KEYS) {
        const raw = e[key].trim();
        patch[key] = raw === '' ? null : Number(raw);
    }
    return patch as CompactPatch;
}

const RESET_PATCH: CompactPatch = {
    strategy: null,
    ceilingRatio: null,
    foldToRatio: null,
    keepTurns: null,
    foldHeadChars: null,
    foldTailChars: null,
    minCollapsibleChars: null,
    toolOutputMaxBytes: null,
    toolOutputMaxLines: null,
    toolResultHardLimitBytes: null,
} as unknown as CompactPatch;

function formatHours(ms: number): string {
    return String(Math.round((ms / 3_600_000) * 100) / 100);
}

function sanitizeNumeric(key: Exclude<keyof Edit, 'strategy'>, raw: string): string {
    if (key === 'ceilingRatio' || key === 'foldToRatio') {
        return raw.replace(/[^0-9.]/g, '').replace(/(\..*)\./g, '$1');
    }
    return raw.replace(/[^0-9]/g, '');
}

export function CompactConfigView() {
    /** 服务端口径（读出来 / 保存回来的值）；编辑中的输入走草稿合并 */
    const [server, setServer] = React.useState<Edit>(EMPTY);
    const [loaded, setLoaded] = React.useState(false);
    const [note, setNote] = React.useState<string | undefined>();
    const [busy, setBusy] = React.useState(false);
    /** 缓存 TTL 兜底（小时；#321）：服务端口径 ms，输入框写小时 */
    const [cacheHours, setCacheHours] = React.useState('24');
    const [cacheNote, setCacheNote] = React.useState<string | undefined>();
    const [cacheBusy, setCacheBusy] = React.useState(false);
    // 设置页长表单草稿：owner = page:compact；提交成功才清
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

    /** 保存（patch 里 null = 该项复位缺省；校验失败服务端会把原因说出来） */
    const save = (patch: CompactPatch, submitted: Edit, reset = false): void => {
        const api = diy.compactConfig;
        if (api === undefined) {
            setNote('这个服务端没有压缩配置接口（旧版本）');
            return;
        }
        setBusy(true);
        setNote(undefined);
        void api.save(patch).then(
            (back) => {
                applyBack(back);
                form.clearIfMatches(submitted);
                setNote(
                    reset
                        ? `已恢复缺省：ceilingRatio ${back.ceilingRatio} · foldToRatio ${back.foldToRatio} · 保留轮次 ${back.keepTurns}`
                        : `已保存：ceilingRatio ${back.ceilingRatio} · foldToRatio ${back.foldToRatio} · 保留轮次 ${back.keepTurns}`,
                );
                setBusy(false);
            },
            (error: unknown) => {
                setNote(error instanceof Error ? error.message : String(error));
                setBusy(false);
            },
        );
    };

    return (
        <div className="h-full min-h-0 overflow-auto p-4">
            <div className="max-w-xl space-y-3">
                <div>
                    <h2 className="text-sm font-semibold text-foreground">压缩</h2>
                    <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                        Work #334：触发与目标统一为 ceilingRatio / foldToRatio 一对比例；未填项走缺省。
                        标「落地后生效」的字段目前只落配置契约、运行时尚未消费（已生效：ceilingRatio / foldToRatio /
                        minCollapsibleChars / keepTurns / foldHeadChars / foldTailChars / strategy）。
                    </p>
                </div>

                <div className="space-y-3 rounded-lg border border-border bg-card p-3">
                    <label className="flex items-center gap-2 text-xs">
                        <span className="shrink-0 text-muted-foreground">压缩策略 strategy</span>
                        <select
                            value={form.value.strategy}
                            disabled={!loaded || busy}
                            onChange={(event) => form.update({ strategy: event.target.value })}
                            className="rounded border border-border bg-background px-1.5 py-1 outline-none focus:border-ring"
                        >
                            <option value="fold">找回记忆（fold，缺省）</option>
                            <option value="recompute">摘要（recompute）</option>
                        </select>
                    </label>
                    <p className="text-xs leading-relaxed text-muted-foreground">
                        strategy：找回记忆（fold，缺省）= 省略折叠（simple-drop，不调 LLM）· 摘要（recompute）= 全重算压缩（LLM 对丢弃段摘要）。
                        系统默认 = 找回记忆（自动压缩 —— 轮首水位 / 跨轮缓存过期 —— 也用这一项：不调 LLM，不会因摘要烧钱）。
                    </p>
                    {FIELDS.map((field, index) => (
                        <div key={field.key} className={index === 0 ? 'border-t border-border pt-3' : 'border-t border-border pt-3'}>
                            <label className="flex items-center gap-2 text-xs">
                                <span className="shrink-0 text-muted-foreground">{field.label}</span>
                                {field.pending === undefined ? null : (
                                    <span className="rounded bg-muted px-1 text-xs text-muted-foreground">
                                        {field.pending} 落地后生效
                                    </span>
                                )}
                                <input
                                    value={form.value[field.key]}
                                    disabled={!loaded || busy}
                                    onChange={(event) =>
                                        form.update({ [field.key]: sanitizeNumeric(field.key, event.target.value) })
                                    }
                                    placeholder={field.placeholder}
                                    inputMode="decimal"
                                    className="ml-auto w-32 rounded border border-border bg-background px-1.5 py-1 tabular-nums outline-none focus:border-ring"
                                />
                            </label>
                            <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">{field.hint}</p>
                        </div>
                    ))}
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
                            onClick={() => save(toPatch(form.value), form.value)}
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
                    <p className="text-xs leading-relaxed text-muted-foreground">
                        落盘在 <code className="font-mono">bot/compact/compact.yaml</code>（压缩配置）与{' '}
                        <code className="font-mono">cache.json</code>（缓存 TTL 兜底），重启仍生效。
                    </p>
                    {note === undefined ? null : <p className="text-xs text-muted-foreground">{note}</p>}
                </div>
            </div>
        </div>
    );
}
