// CompactConfigView.tsx —— 「设置 → 压缩」这一页（2026-12-10 用户：压缩单独一页）。
//
// 从 ModelConfigView 左栏底部搬出来的：那边是「用哪个模型 / 谁家的账号」，
// 这里是「什么时候把历史折叠掉」—— 两件事的读者与改法不同，挤在一起会互相淹没。
//
// 目前只有一个旋钮：**自动压缩的触发线**（token）。它在默认口径下由窗口推算
// （窗口 − max(10%, 16k)，1M 窗口 ≈ 943k），正常对话摸不到 —— 所以给一个覆盖值，
// 填 2000 之类就能几轮内看见自动压缩真的跑起来（用户 2026-12-09 的诉求）。
// 留空 / 「恢复缺省」= 按窗口推算，**不是关掉压缩**。

import { diy2 } from '@diy-agent/entity-chat';
import * as React from 'react';

export function CompactConfigView() {
    const [value, setValue] = React.useState('');
    const [loaded, setLoaded] = React.useState(false);
    const [note, setNote] = React.useState<string | undefined>();
    const [busy, setBusy] = React.useState(false);

    React.useEffect(() => {
        let alive = true;
        const api = diy2.compactConfig;
        if (api === undefined) {
            setLoaded(true);
            return;
        }
        void api
            .get()
            .then((back) => {
                if (alive) setValue(back.triggerTokens === null ? '' : String(back.triggerTokens));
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

    const save = (next: number | null): void => {
        const api = diy2.compactConfig;
        if (api === undefined) {
            setNote('这个服务端没有压缩配置接口（旧版本）');
            return;
        }
        setBusy(true);
        setNote(undefined);
        void api.save({ triggerTokens: next }).then(
            (back) => {
                setValue(back.triggerTokens === null ? '' : String(back.triggerTokens));
                setNote(
                    back.triggerTokens === null
                        ? '已恢复缺省（按模型窗口推算）'
                        : `已保存：超过 ${String(back.triggerTokens)} token 就自动压`,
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
                    <h2 className="text-sm font-semibold text-foreground">自动压缩</h2>
                    <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                        会话的输入超过这条线，下一轮开始前先把较早的历史折叠掉。
                        默认按模型窗口推算（窗口 − max(10%, 16k)），一般不用于日常调整。
                    </p>
                </div>

                <div className="rounded-lg border border-border bg-card p-3">
                    <label className="flex items-center gap-2 text-xs">
                        <span className="shrink-0 text-muted-foreground">触发线</span>
                        <input
                            value={value}
                            disabled={!loaded || busy}
                            onChange={(event) => setValue(event.target.value.replace(/[^0-9]/g, ''))}
                            placeholder="缺省（按窗口推算）"
                            inputMode="numeric"
                            className="w-28 rounded border border-border bg-background px-1.5 py-1 tabular-nums outline-none focus:border-ring"
                        />
                        <span className="text-muted-foreground">token</span>
                    </label>
                    <div className="mt-2 flex items-center gap-1.5">
                        <button
                            type="button"
                            disabled={!loaded || busy}
                            onClick={() => save(value === '' ? null : Number(value))}
                            className="rounded border border-border px-2 py-1 text-[11px] hover:bg-muted disabled:opacity-50"
                        >
                            保存
                        </button>
                        <button
                            type="button"
                            disabled={!loaded || busy}
                            onClick={() => save(null)}
                            className="rounded border border-border px-2 py-1 text-[11px] text-muted-foreground hover:bg-muted disabled:opacity-50"
                        >
                            恢复缺省
                        </button>
                    </div>
                    <p className="mt-2 text-[11px] leading-relaxed text-muted-foreground">
                        设成小值（如 2000）可以几轮内看到自动压缩真的跑起来；留空 = 按模型窗口推算（默认行为，不是关闭压缩）。
                        落盘在 <code className="font-mono">compact.json</code>，重启仍生效。
                    </p>
                    {note === undefined ? null : <p className="mt-1 text-[11px] text-muted-foreground">{note}</p>}
                </div>
            </div>
        </div>
    );
}
