// WorkflowBotsBar.tsx —— 工作流对话 view 里的「按 bot 的参数条」（2026-12-04 用户要的）。
//
// 任务房是单 bot：模型 / 花费 / 上下文都塞在输入框底栏。工作流是多 bot（dev、review…），
// 这些参数必须**每个 bot 各看各的** —— 这条 bar 就是那件事：
//   · 一排 bot chip（名字 + 模型 + 本 run 花费），点谁切到谁；
//   · 选中 bot 的参数行：模型（点开改，实例级）、effort、花费。
// 上下文压缩沿用会话面的 `ContextPanel`（它本来就按 bot 列、按 bot 压），不在这里重写。
//
// 组件复用：ModelChip / ModelSelectPanel / Mood…全部来自 `@diy-agent/entity-chat`；
// 本文件只做「按 bot 取数 + 选中态」这一层。

import * as React from 'react';

import {
    JobsChip,
    Modal,
    ModelChip,
    ModelSelectPanel,
    diy2,
    modelLabel,
    useBotRows,
    useBots,
    useEffortOptions,
    useProviders,
} from '@diy-agent/entity-chat';

/** 每个 bot 的累计花费（usage.summary 按 bot 聚合；bot id 是实例级的，天然对齐这次 run） */
export function useBotCosts(): Map<string, number> {
    const [costs, setCosts] = React.useState<Map<string, number>>(new Map());
    React.useEffect(() => {
        let alive = true;
        void diy2.usage
            .summary({ groupBy: 'bot' })
            .then((summary) => {
                if (!alive) return;
                const map = new Map<string, number>();
                const buckets = (summary as { buckets?: { key: string; cost: number }[] }).buckets ?? [];
                for (const bucket of buckets) map.set(bucket.key, bucket.cost);
                setCosts(map);
            })
            .catch(() => undefined);
        return () => {
            alive = false;
        };
    }, []);
    return costs;
}

/** 只留下模型短名（`chen56@opencode/deepseek-v4.1-flash` → `deepseek-v4.1-flash`） */
function shortModel(_providers: ReturnType<typeof useProviders>, key: string): string {
    if (key === '') return '';
    const tail = key.split('/').pop() ?? key;
    return tail;
}

export function WorkflowBotsBar({ stepBots }: { stepBots: Record<string, string> }): React.JSX.Element | null {
    const bots = useBots();
    const providers = useProviders();
    const { rows } = useBotRows(true);
    const costs = useBotCosts();
    const steps = Object.keys(stepBots);
    const [selected, setSelected] = React.useState<string>('');
    const [picking, setPicking] = React.useState(false);
    const [busy, setBusy] = React.useState(false);
    const [error, setError] = React.useState('');

    const current = steps.includes(selected) ? selected : (steps[0] ?? '');
    const botId = current === '' ? '' : (stepBots[current] ?? '');
    // 模型**优先读 BotRow**：它带实例级覆盖（bots.model_key）。shell.bots 只有 profile 的模型，
    // 所以「给 dev 换模型」之后这里若读 bots 就永远显示旧的（2026-12-04 审计发现）
    const modelKey = rows.find((row) => row.botId === botId)?.modelKey ?? bots[botId]?.modelKey ?? '';
    const { efforts } = useEffortOptions(modelKey);

    if (steps.length === 0) return null;

    const save = (key: string): void => {
        if (botId === '') return;
        setBusy(true);
        setError('');
        void diy2.botProfiles
            .setBotModel({ botId, modelKey: key === '' ? null : key })
            .then(() => {
                setPicking(false);
            })
            .catch((reason: unknown) => setError(reason instanceof Error ? reason.message : String(reason)))
            .finally(() => setBusy(false));
    };

    return (
        <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-border px-2 py-1.5">
            {steps.map((step) => {
                const id = stepBots[step] ?? '';
                const model = rows.find((row) => row.botId === id)?.modelKey ?? bots[id]?.modelKey ?? '';
                const cost = costs.get(id);
                const active = step === current;
                return (
                    <button
                        key={step}
                        type="button"
                        onClick={() => setSelected(step)}
                        className={
                            active
                                ? 'flex items-center gap-1 rounded-md border border-sky-500/50 bg-sky-500/10 px-1.5 py-0.5 text-xs'
                                : 'flex items-center gap-1 rounded-md border border-border px-1.5 py-0.5 text-xs text-muted-foreground hover:bg-accent'
                        }
                    >
                        <span className="font-mono font-medium">{step}</span>
                        {model !== '' && <span className="opacity-80">{shortModel(providers, model)}</span>}
                        {cost !== undefined && (
                            <span className="tabular-nums opacity-70">${cost.toFixed(4)}</span>
                        )}
                    </button>
                );
            })}

            {/* 选中 bot 的参数行：模型可改（实例级），effort 只读展示（改 effort 仍走配置页） */}
            <span className="ml-auto flex items-center gap-1.5">
                <ModelChip value={modelKey} onClick={() => setPicking(true)} />
                {efforts.length > 0 && (
                    <span className="rounded-md border border-border px-1.5 py-0.5 text-xs text-muted-foreground">
                        effort {efforts.length}
                    </span>
                )}
                {/* 后台任务：只看选中的这个 bot 起的（工作流多 bot，混在一起看不懂） */}
                <JobsChip botId={botId === '' ? undefined : botId} />
            </span>

            {error !== '' && <span className="w-full text-xs text-destructive">{error}</span>}

            {picking && (
                <Modal title={`${current} 的模型`} onClose={() => setPicking(false)}>
                    <ModelSelectPanel current={modelKey} onPick={save} onClose={() => setPicking(false)} />
                    {busy && <div className="p-2 text-xs text-muted-foreground">保存中…</div>}
                </Modal>
            )}
        </div>
    );
}
