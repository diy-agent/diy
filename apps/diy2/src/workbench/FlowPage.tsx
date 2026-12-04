// FlowPage.tsx —— 新版工作流页（2026-12-04 第三轮简化后的形态）。
//
// 一个 run = 一个任务单元 + 模板定义的阶段序列。页面三块：
//   · 顶部：阶段进度条（点段看阶段）+ 当前阶段可做的动作（下一步 / 打回 / 取消 / 导出）
//   · 左侧：需求文档（markdown 文本，失焦保存）+ 验收项清单（bot 完成 / 人验收两个勾 + 备注）
//   · 右侧：这个 run 的房间（复用会话面）
//
// 为什么文档用 textarea 而不是富文本编辑器：第一版先把事实跑通 —— 编辑体验可以后换，
// 但「正文是一份文本、验收项是一列清单」这个结构是这一轮定的（用户 2026-12-04）。

import * as React from 'react';

import { ShadcnSurface, diy2, useAddress } from '@diy-agent/entity-chat';
import { Button } from '@diy-agent/ui-shadcn';

interface Stage {
    id: string;
    name: string;
    actor: 'bot' | 'human' | 'action';
    advance: 'auto' | 'human';
    instruction?: string;
}

interface AcceptanceItem {
    id: string;
    text: string;
    botDone: boolean;
    humanDone: boolean;
    note: string;
}

interface Snapshot {
    runId: string;
    taskId: string;
    title: string;
    stages: Stage[];
    currentStage: string | null;
    status: 'running' | 'waiting' | 'blocked' | 'completed' | 'cancelled';
    doc: string;
    acceptance: AcceptanceItem[];
    roomId: string | null;
    backTargets: Stage[];
    actions: string[];
    running: boolean;
    round: number;
    stepRuns: { id: string; stage: string; status: string; createdAt: number; finishedAt: number | null }[];
}

const STATUS_TEXT: Record<Snapshot['status'], string> = {
    running: '进行中',
    waiting: '等人',
    blocked: '卡住',
    completed: '已完成',
    cancelled: '已取消',
};

export function FlowPage(): React.JSX.Element {
    const address = useAddress();
    const runId = address.id;
    const [snap, setSnap] = React.useState<Snapshot | null>(null);
    const [error, setError] = React.useState('');
    const [busy, setBusy] = React.useState(false);
    const [doc, setDoc] = React.useState('');
    const [docDirty, setDocDirty] = React.useState(false);
    const [backOpen, setBackOpen] = React.useState(false);
    const [backReason, setBackReason] = React.useState('');
    const [backTarget, setBackTarget] = React.useState('');

    // 轮询（3s）：这一代没有事件流，状态由 flow.status 一次给全
    React.useEffect(() => {
        if (runId === '') return;
        let alive = true;
        const pull = (): void => {
            void diy2.flow
                .status(runId)
                .then((result) => {
                    if (!alive) return;
                    const next = result as Snapshot | null;
                    if (next === null) {
                        setError('这次运行不存在');
                        return;
                    }
                    setSnap(next);
                    setError('');
                    if (!docDirty) setDoc(next.doc);
                })
                .catch((reason: unknown) => {
                    if (alive) setError(reason instanceof Error ? reason.message : String(reason));
                });
        };
        pull();
        const timer = setInterval(pull, 3000);
        return () => {
            alive = false;
            clearInterval(timer);
        };
    }, [runId, docDirty]);

    const act = (run: () => Promise<unknown>): void => {
        setBusy(true);
        void run()
            .catch((reason: unknown) => setError(reason instanceof Error ? reason.message : String(reason)))
            .finally(() => setBusy(false));
    };

    if (error !== '' && snap === null) {
        return <div className="flex flex-1 items-center justify-center text-sm text-muted-foreground">{error}</div>;
    }
    if (snap === null) {
        return <div className="flex flex-1 items-center justify-center text-sm text-muted-foreground">读取运行…</div>;
    }

    const current = snap.stages.find((stage) => stage.id === snap.currentStage) ?? null;
    const stageIndex = snap.stages.findIndex((stage) => stage.id === snap.currentStage);
    const finished = new Set(
        snap.stepRuns.filter((step) => step.status === 'passed').map((step) => step.stage),
    );
    // 当前阶段之前、且模板里有的，都算「已走过」
    const doneStages = new Set(snap.stages.slice(0, Math.max(0, stageIndex)).map((stage) => stage.id));
    for (const id of finished) doneStages.add(id);

    const saveDoc = (): void => {
        act(async () => {
            await diy2.flow.setDoc(runId, doc);
            setDocDirty(false);
        });
    };

    return (
        <div className="wb-chat flex h-full flex-col">
            {/* 阶段条 */}
            <div className="flex flex-wrap items-center gap-1.5 border-b border-border bg-muted/20 px-3 py-2">
                {snap.stages.map((stage, index) => {
                    const now = stage.id === snap.currentStage;
                    const done = doneStages.has(stage.id) && !now;
                    return (
                        <React.Fragment key={stage.id}>
                            <span
                                title={`${stage.id} · ${stage.actor === 'bot' ? 'bot' : stage.actor === 'human' ? '人' : '动作'} · ${stage.advance === 'auto' ? '自动进下一段' : '等人点'}`}
                                className={`flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs ${
                                    now
                                        ? 'border-sky-500/50 bg-sky-500/10 text-foreground'
                                        : done
                                          ? 'border-transparent text-foreground'
                                          : 'border-transparent text-muted-foreground'
                                }`}
                            >
                                <span
                                    className={`size-1.5 rounded-full ${
                                        now ? 'bg-sky-400' : done ? 'bg-emerald-400' : 'bg-muted-foreground/40'
                                    }`}
                                />
                                {stage.name}
                            </span>
                            {index < snap.stages.length - 1 && <span className="text-xs text-border">→</span>}
                        </React.Fragment>
                    );
                })}
                <span className="ml-auto flex items-center gap-1.5 text-xs text-muted-foreground">
                    <span>{STATUS_TEXT[snap.status]}</span>
                    {snap.round > 0 && <span className="tabular-nums">· 第 {snap.round + 1} 轮</span>}
                    {current?.actor !== 'bot' && snap.status !== 'completed' && snap.status !== 'cancelled' && (
                        <Button
                            size="sm"
                            variant="outline"
                            className="h-6 px-2 text-xs"
                            disabled={busy}
                            onClick={() => {
                                act(() => diy2.flow.advance(runId));
                            }}
                        >
                            下一步
                        </Button>
                    )}
                    {snap.backTargets.length > 0 && (
                        <Button
                            size="sm"
                            variant="ghost"
                            className="h-6 px-2 text-xs text-amber-400"
                            disabled={busy}
                            onClick={() => {
                                setBackTarget(snap.backTargets[snap.backTargets.length - 1]?.id ?? '');
                                setBackOpen(true);
                            }}
                        >
                            打回
                        </Button>
                    )}
                    {snap.status !== 'completed' && snap.status !== 'cancelled' && (
                        <Button
                            size="sm"
                            variant="ghost"
                            className="h-6 px-2 text-xs text-destructive"
                            disabled={busy}
                            onClick={() => {
                                act(() => diy2.flow.cancel(runId));
                            }}
                        >
                            取消
                        </Button>
                    )}
                </span>
            </div>

            <div className="flex min-h-0 flex-1">
                {/* 左：需求文档 + 验收项 */}
                <div className="flex w-[46%] min-w-0 flex-col gap-2 overflow-y-auto border-r border-border p-3">
                    <div className="rounded-xl border border-border/60 bg-muted/30 p-2">
                        <div className="flex items-center gap-2 px-1 pb-1 text-xs text-muted-foreground">
                            <span className="text-foreground">需求文档</span>
                            <span>bot / 人都能改 · 可导出 md</span>
                            <span className="ml-auto flex gap-1">
                                <Button
                                    size="sm"
                                    variant="ghost"
                                    className="h-6 px-2 text-xs"
                                    onClick={() => {
                                        act(async () => {
                                            const result = (await diy2.flow.exportDoc(runId)) as { markdown?: string };
                                            const blob = new Blob([result.markdown ?? ''], { type: 'text/markdown' });
                                            const url = URL.createObjectURL(blob);
                                            const link = document.createElement('a');
                                            link.href = url;
                                            link.download = `${snap.title}.md`;
                                            link.click();
                                            URL.revokeObjectURL(url);
                                        });
                                    }}
                                >
                                    导出 md
                                </Button>
                                {docDirty && (
                                    <Button size="sm" className="h-6 px-2 text-xs" onClick={saveDoc} disabled={busy}>
                                        保存
                                    </Button>
                                )}
                            </span>
                        </div>
                        <textarea
                            value={doc}
                            onChange={(event) => {
                                setDoc(event.target.value);
                                setDocDirty(true);
                            }}
                            onBlur={() => {
                                if (docDirty) saveDoc();
                            }}
                            placeholder="写下这次要做什么、边界在哪…（bot 也会读它）"
                            className="min-h-40 w-full resize-y rounded-lg border border-border/60 bg-card p-2 font-mono text-xs text-foreground outline-none focus:border-sky-500/50"
                        />
                    </div>

                    <div className="rounded-xl border border-border/60 bg-muted/30 p-2">
                        <div className="flex items-center gap-2 px-1 pb-1 text-xs text-muted-foreground">
                            <span className="text-foreground">验收项</span>
                            <span className="tabular-nums">
                                bot {snap.acceptance.filter((item) => item.botDone).length}/
                                {snap.acceptance.length} · 人 {snap.acceptance.filter((item) => item.humanDone).length}/
                                {snap.acceptance.length}
                            </span>
                            <Button
                                size="sm"
                                variant="ghost"
                                className="ml-auto h-6 px-2 text-xs"
                                disabled={busy}
                                onClick={() => {
                                    const text = window.prompt('新的验收项（怎么算做完）');
                                    if (text !== null && text.trim() !== '') {
                                        act(() => diy2.flow.addAcceptance(runId, text.trim()));
                                    }
                                }}
                            >
                                + 加一条
                            </Button>
                        </div>
                        <div className="flex flex-col gap-1.5">
                            {snap.acceptance.length === 0 && (
                                <div className="px-1 py-2 text-xs text-muted-foreground">还没有验收项</div>
                            )}
                            {snap.acceptance.map((item) => (
                                <div
                                    key={item.id}
                                    className="rounded-lg border border-border/60 bg-card px-2 py-1.5 text-xs shadow-xs"
                                >
                                    <div className="flex items-start gap-2">
                                        <span className="min-w-0 flex-1 text-sm">{item.text}</span>
                                        <button
                                            type="button"
                                            onClick={() => {
                                                act(() => diy2.flow.toggleAcceptance(runId, item.id, 'botDone'));
                                            }}
                                            className={`shrink-0 rounded-full border px-2 py-0.5 text-xs ${
                                                item.botDone
                                                    ? 'border-sky-500/40 text-sky-400'
                                                    : 'border-border text-muted-foreground'
                                            }`}
                                        >
                                            bot ✓
                                        </button>
                                        <button
                                            type="button"
                                            onClick={() => {
                                                act(() => diy2.flow.toggleAcceptance(runId, item.id, 'humanDone'));
                                            }}
                                            className={`shrink-0 rounded-full border px-2 py-0.5 text-xs ${
                                                item.humanDone
                                                    ? 'border-emerald-500/40 text-emerald-400'
                                                    : 'border-border text-muted-foreground'
                                            }`}
                                        >
                                            人 ✓
                                        </button>
                                    </div>
                                    {item.note !== '' && (
                                        <div className="mt-1 border-t border-border/50 pt-1 text-xs text-muted-foreground">
                                            备注：{item.note}
                                        </div>
                                    )}
                                </div>
                            ))}
                        </div>
                    </div>

                    {error !== '' && <div className="text-xs text-destructive">{error}</div>}
                </div>

                {/* 右：这个 run 的房间 */}
                <div className="flex min-w-0 flex-1 flex-col">
                    {snap.roomId !== null ? (
                        <ShadcnSurface targetId={snap.roomId} />
                    ) : (
                        <div className="flex flex-1 items-center justify-center text-sm text-muted-foreground">
                            这次运行还没有房间
                        </div>
                    )}
                </div>
            </div>

            {/* 打回浮层：只列之前阶段 */}
            {backOpen && (
                <div className="fixed inset-0 z-30 flex items-center justify-center bg-black/50">
                    <div className="w-96 rounded-xl border border-border bg-card p-3">
                        <div className="mb-2 text-sm font-medium">打回到哪个阶段？</div>
                        <div className="mb-2 flex flex-wrap gap-1.5">
                            {snap.backTargets.map((stage) => (
                                <Button
                                    key={stage.id}
                                    size="sm"
                                    variant={stage.id === backTarget ? 'secondary' : 'outline'}
                                    className="h-6 px-2 text-xs"
                                    onClick={() => setBackTarget(stage.id)}
                                >
                                    {stage.name}
                                </Button>
                            ))}
                        </div>
                        <textarea
                            value={backReason}
                            onChange={(event) => setBackReason(event.target.value)}
                            placeholder="原因（会记在阶段历史里，bot 会读到）"
                            className="mb-2 min-h-16 w-full resize-y rounded-lg border border-border/60 bg-background p-2 text-xs outline-none"
                        />
                        <div className="flex justify-end gap-2">
                            <Button size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={() => setBackOpen(false)}>
                                取消
                            </Button>
                            <Button
                                size="sm"
                                className="h-7 px-2 text-xs"
                                disabled={busy || backTarget === ''}
                                onClick={() => {
                                    act(async () => {
                                        await diy2.flow.back(runId, backTarget, backReason.trim() || undefined);
                                        setBackOpen(false);
                                        setBackReason('');
                                    });
                                }}
                            >
                                确认打回
                            </Button>
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
}
