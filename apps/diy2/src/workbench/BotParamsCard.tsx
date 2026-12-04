// BotParamsCard.tsx —— 输入框上方的「bot 参数卡」（2026-12-04 用户要的）。
//
// 为什么是一张卡而不是一排 chip：工作流 room 是多 bot，每个人各用各的模型 / 上下文 / 花费。
// 一排 chip 只能显示一个 bot 的参数，想看另一个就得切；卡是**列表**，一屏能并排比。
//
// 行为（用户 2026-12-04）：
//   · 默认只列**当前对话人**（输入框里没 @ → 主 bot）；
//   · @ 了多个 → 就列多个；
//   · 「全部 bot」按钮 → 列出本 room 所有 bot，每个一行：模型 / 上下文 / 花费 / effort / 停止。
//
// 数据源各归各：模型读 BotRow（带实例覆盖）、上下文读 session stats、花费读 usage 按 bot 聚合。

import * as React from 'react';

import {
    ModelChip,
    ModelSelectPanel,
    Modal,
    contextWindowOf,
    conversationOf,
    contextWindowLabel,
    diy2,
    useBotRows,
    useComposerMentions,
    useEffortOptions,
    useProviders,
    useStore,
} from '@diy-agent/entity-chat';
import { Button } from '@diy-agent/ui-shadcn';

import { useBotCosts } from './WorkflowBotsBar';

export function BotParamsCard({
    roomId,
    stepBots,
}: {
    roomId: string;
    stepBots: Record<string, string>;
}): React.JSX.Element | null {
    const store = useStore();
    const providers = useProviders();
    const { rows } = useBotRows(true);
    const costs = useBotCosts();
    const mentioned = useComposerMentions(roomId);
    const [open, setOpen] = React.useState(false);
    const [picking, setPicking] = React.useState<string | null>(null);
    const [error, setError] = React.useState('');

    const sessions = store.sessions[roomId] ?? [];
    const conversation = React.useMemo(() => conversationOf(roomId), [roomId]);

    const all = Object.entries(stepBots).map(([node, botId]) => ({ node, botId }));
    if (all.length === 0) return null;
    const main = all[0];
    if (main === undefined) return null;
    // 默认：当前对话人（@ 过谁就列谁）；展开：本 room 全部
    const shown = open
        ? all
        : mentioned.length === 0
          ? [main]
          : all.filter((entry) => mentioned.includes(entry.botId));
    const list = shown.length === 0 ? [main] : shown;

    const pickModel = (botId: string): void => {
        setPicking(botId);
        setError('');
    };

    const saveModel = (botId: string, key: string): void => {
        void diy2.botProfiles
            .setBotModel({ botId, modelKey: key === '' ? null : key })
            .then(() => {
                setPicking(null);
            })
            .catch((reason: unknown) => setError(reason instanceof Error ? reason.message : String(reason)));
    };

    const pickingNode = all.find((entry) => entry.botId === picking);



    return (
        <div className="mx-2 rounded-lg border border-border/60 bg-muted/20">
            <div className="flex items-center gap-1.5 px-2 py-1 text-xs text-muted-foreground">
                <span>{open ? '本房间全部 bot' : '当前对话'}</span>
                <span className="tabular-nums">({String(list.length)})</span>
                <button
                    type="button"
                    onClick={() => setOpen((value) => !value)}
                    className="ml-auto rounded px-1 hover:bg-accent/50 hover:text-foreground"
                >
                    {open ? '收起' : `全部 ${String(all.length)} 个`}
                </button>
            </div>
            {list.map((entry) => (
                <BotParamRow
                    key={entry.botId}
                    node={entry.node}
                    botId={entry.botId}
                    providerList={providers}
                    modelKey={rows.find((item) => item.botId === entry.botId)?.modelKey ?? ''}
                    tokens={sessions.find((session) => session.botId === entry.botId)?.stats.tokens ?? 0}
                    cost={costs.get(entry.botId)}
                    running={rows.find((item) => item.botId === entry.botId)?.state === 'running'}
                    onPickModel={() => pickModel(entry.botId)}
                    onStop={() => conversation.stop(entry.botId)}
                />
            ))}
            {error !== '' && <div className="px-2 pb-1 text-xs text-destructive">{error}</div>}
            {picking !== null && (
                <Modal title={`${pickingNode?.node ?? ''} 的模型`} onClose={() => setPicking(null)}>
                    <ModelSelectPanel
                        current={rows.find((item) => item.botId === picking)?.modelKey ?? ''}
                        onPick={(key) => saveModel(picking, key)}
                        onClose={() => setPicking(null)}
                    />
                </Modal>
            )}
        </div>
    );
}


/** 一行：名字 / 模型（可点改）/ 上下文 / 花费 / effort 档位 / 停止（在跑才出现） */
function BotParamRow({
    node,
    botId,
    providerList,
    modelKey,
    tokens,
    cost,
    running,
    onPickModel,
    onStop,
}: {
    node: string;
    botId: string;
    providerList: ReturnType<typeof useProviders>;
    modelKey: string;
    tokens: number;
    cost: number | undefined;
    running: boolean;
    onPickModel: () => void;
    onStop: () => void;
}): React.JSX.Element {
    const window = contextWindowOf(providerList, modelKey);
    const ratio = window === undefined || window === 0 ? undefined : Math.min(1, tokens / window);
    const { efforts, defaultEffort } = useEffortOptions(modelKey);
    return (
        <div className="flex items-center gap-2 border-t border-border/50 px-2 py-1 text-xs">
            <span className="w-16 shrink-0 truncate font-mono text-foreground">{node}</span>
            <ModelChip value={modelKey} onClick={onPickModel} />
            <span className="flex items-center gap-1 text-muted-foreground">
                {ratio !== undefined ? (
                    <>
                        <span className="h-1 w-10 shrink-0 overflow-hidden rounded-full bg-border">
                            <span
                                className={`block h-full ${ratio >= 0.8 ? 'bg-amber-400' : 'bg-muted-foreground/60'}`}
                                style={{ width: `${String(Math.round(ratio * 100))}%` }}
                            />
                        </span>
                        <span className="tabular-nums">{String(Math.round(ratio * 100))}%</span>
                        <span className="opacity-60">{contextWindowLabel(providerList, modelKey)}</span>
                    </>
                ) : (
                    <span className="opacity-60">窗口未知</span>
                )}
            </span>
            {cost !== undefined && <span className="tabular-nums text-muted-foreground">${cost.toFixed(4)}</span>}
            {efforts.length > 0 && (
                <span className="text-muted-foreground/70">
                    effort {defaultEffort !== '' ? defaultEffort : `${String(efforts.length)} 档`}
                </span>
            )}
            {running && (
                <Button
                    variant="ghost"
                    size="sm"
                    className="ml-auto h-6 px-1.5 text-xs text-destructive"
                    onClick={onStop}
                >
                    停止
                </Button>
            )}
        </div>
    );
}
