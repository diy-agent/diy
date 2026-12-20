// DefaultModelCard.tsx —— 默认模型 / 视觉模型卡（在「机器人」页顶部）。
//
// 2026-11-28 用户：默认模型配置 panel 移到 bot 配置去 —— 它管的就是「新建 bot / 房间继承哪个模型」。
// 2026-12-07：全局视觉模型也放这里，和默认模型并列。它管的是 read_image 用哪个模型：
//   ① 配了 visionModel → 用它；
//   ② 没配 → 当前模型 image-capable 才用；
//   ③ 都没有 → 不注册 read_image。
//
// 只列「真能发出去」的组合（provider 有填 key 的账号、模型是勾选过的）；没配置时是空态。
// 不兜底：没设就是空，`ModelSelectButton` 的 emptyText 直说「未设置」。

import { ModelSelectButton, modelConfig, type ModelConfigSnapshot } from '@diy-agent/entity-chat';
import * as React from 'react';

function messageOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/**
 * 说明文字收进一个「?」图标：点开才展开（2026-12-20 用户：帮助都折叠为问号图标，隐藏二级信息）。
 * 展开内容绝对定位浮在下面，不挤动卡片布局；再点一次或点旁边就收起来（details 行为）。
 */
function HelpIcon({ text }: { text: string }) {
    return (
        <details className="relative shrink-0">
            <summary
                title="说明"
                aria-label="说明"
                className="flex size-4 cursor-pointer list-none items-center justify-center rounded-full border border-border text-xs leading-none text-muted-foreground hover:bg-muted hover:text-foreground"
            >
                ?
            </summary>
            <div className="absolute left-0 top-full z-10 mt-1 w-72 rounded-md border border-border bg-card p-2 text-xs leading-relaxed text-muted-foreground shadow-md">
                {text}
            </div>
        </details>
    );
}

export function DefaultModelCard() {
    const [snapshot, setSnapshot] = React.useState<ModelConfigSnapshot>();
    const [busy, setBusy] = React.useState(false);
    const [error, setError] = React.useState<string>();

    React.useEffect(() => {
        modelConfig
            .read()
            .then(setSnapshot)
            .catch((cause: unknown) => setError(messageOf(cause)));
    }, []);

    const save = React.useCallback((run: Promise<ModelConfigSnapshot>) => {
        setBusy(true);
        setError(undefined);
        run
            .then(setSnapshot)
            .catch((cause: unknown) => setError(messageOf(cause)))
            .finally(() => setBusy(false));
    }, []);

    const value = snapshot?.defaultModelKey ?? '';
    const visionValue = snapshot?.visionModelKey ?? '';

    return (
        <div className="flex flex-col gap-2">
            <div className="rounded-lg border border-border border-l-2 border-l-ring bg-card px-2.5 py-2">
                <div className="flex items-center justify-between gap-2">
                    <span className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                        默认模型
                        <HelpIcon text="新建任务 / 项目 / bot 继承它；没设就真的没有，不会拿别的模型顶替。" />
                    </span>
                    {value === '' ? null : (
                        <button
                            type="button"
                            onClick={() => save(modelConfig.saveDefaultModel(null))}
                            disabled={busy}
                            className="text-xs text-muted-foreground hover:text-foreground"
                        >
                            清空
                        </button>
                    )}
                </div>
                <div className="mt-1" title={value}>
                    <ModelSelectButton
                        value={value}
                        onPick={(key) => save(modelConfig.saveDefaultModel(key))}
                        emptyText="（未设置 · 点开选择）"
                    />
                </div>
            </div>

            <div className="rounded-lg border border-border border-l-2 border-l-ring bg-card px-2.5 py-2">
                <div className="flex items-center justify-between gap-2">
                    <span className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                        视觉模型
                        <HelpIcon text="`read_image` 优先用它；没设则当前模型支持 image 时用当前模型；两者都不支持就不注册工具。 必须选择 image-capable 的模型。" />
                    </span>
                    {visionValue === '' ? null : (
                        <button
                            type="button"
                            onClick={() => save(modelConfig.saveVisionModel(null))}
                            disabled={busy}
                            className="text-xs text-muted-foreground hover:text-foreground"
                        >
                            清空
                        </button>
                    )}
                </div>
                <div className="mt-1" title={visionValue}>
                    <ModelSelectButton
                        value={visionValue}
                        onPick={(key) => save(modelConfig.saveVisionModel(key))}
                        emptyText="（未设置 · 用当前 image 模型）"
                    />
                </div>
            </div>

            {error === undefined ? null : <p className="text-xs text-destructive">{error}</p>}
        </div>
    );
}
