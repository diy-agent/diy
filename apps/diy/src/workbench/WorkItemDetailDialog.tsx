// WorkItemDetailDialog.tsx —— 点「待我处理」里的一条 / 左栏 Works 卡片里的一条 → 看这条 WorkItem 全貌。
//
// 以前只有一行截断文本 + 验收/打回按钮，点不进去看详情（Work 页已删）。这个弹窗回答三件事：
//   · 全文（workItems.get 的 need.workitem，Markdown 渲染）；
//   · worker 写的 deliverable / receipt（workItems.storage 的原始行，库里真源，不加工）；
//   · 所属 Work（可「聚焦所属 Work」回到那个 Work 的 dir bot 页）。
import * as React from 'react';

import { Button } from '@diy-agent/ui-shadcn';
import { Markdown, Modal, diy, openWork } from '@diy-agent/entity-chat';

export type WorkItemDetailRef = {
    workId: string;
    workTitle: string;
    workitemId: string;
    /** 已知的短标签（`#3 标题…`），用来先占位标题，详情回来前不至于空 */
    label?: string;
};

type DetailShape = {
    need?: { number?: number; workitem?: string; status?: string };
    decisions?: Array<{ seq?: number; at?: number; kind?: string; text?: string }>;
    notes?: Array<{ seq?: number; at?: number; kind?: string; text?: string }>;
};

const STATUS_LABEL: Record<string, string> = {
    open: '未做',
    done: '待验收',
    closed: '已验收',
};

function asText(value: unknown): string {
    return typeof value === 'string' ? value.trim() : '';
}

export function WorkItemDetailDialog({
    target,
    onClose,
}: {
    target: WorkItemDetailRef;
    onClose: () => void;
}): React.JSX.Element {
    const { workId, workTitle, workitemId } = target;
    const [detail, setDetail] = React.useState<DetailShape | null>(null);
    const [raw, setRaw] = React.useState<Record<string, unknown> | null>(null);
    const [error, setError] = React.useState<string | null>(null);

    React.useEffect(() => {
        let alive = true;
        setDetail(null);
        setRaw(null);
        setError(null);
        void Promise.all([
            diy.workItems.get(workId, workitemId) as Promise<DetailShape>,
            // storage 拉整张 work_items 原样表（含 deliverable / receipt 两列）—— 拿不到不算失败
            diy.workItems.storage(workId).catch(() => null),
        ])
            .then(([body, storage]) => {
                if (!alive) return;
                setDetail(body);
                const rows =
                    (storage as unknown as { workItems?: Array<Record<string, unknown>> } | null)?.workItems ?? [];
                setRaw(rows.find((row) => row['id'] === workitemId) ?? null);
            })
            .catch((cause: unknown) => {
                if (alive) setError(cause instanceof Error ? cause.message : String(cause));
            });
        return () => {
            alive = false;
        };
    }, [workId, workitemId]);

    const fullText = detail?.need?.workitem ?? asText(raw?.['workitem']);
    const status = detail?.need?.status ?? asText(raw?.['status']);
    const number =
        detail?.need?.number ?? (typeof raw?.['number'] === 'number' ? (raw['number'] as number) : undefined);
    const deliverable = asText(raw?.['deliverable']);
    const receipt = asText(raw?.['receipt']);
    const decisions = detail?.decisions ?? [];
    const notes = detail?.notes ?? [];

    return (
        <Modal title={`WorkItem ${number === undefined ? workitemId : `#${number}`}`} onClose={onClose} size="wide">
            <div className="flex min-w-0 flex-col gap-2 text-xs" data-workitem-detail-dialog={workitemId}>
                <div className="flex min-w-0 flex-wrap items-center gap-2 text-muted-foreground">
                    <span className="min-w-0 truncate">所属 Work：{workTitle}</span>
                    {status !== '' ? (
                        <span className="shrink-0 rounded-full border border-border px-1.5">
                            {STATUS_LABEL[status] ?? status}
                        </span>
                    ) : null}
                    <Button
                        size="xs"
                        variant="outline"
                        className="ml-auto shrink-0"
                        data-workitem-focus-work
                        title="回到这个 Work 的 dir bot 页并聚焦它"
                        onClick={() => {
                            void openWork(workId);
                            onClose();
                        }}
                    >
                        聚焦所属 Work
                    </Button>
                </div>

                {error !== null ? <div className="text-destructive">读取详情失败：{error}</div> : null}
                {detail === null && error === null ? <div className="text-muted-foreground">读取中…</div> : null}

                {detail !== null ? (
                    <section className="flex min-w-0 flex-col gap-1" data-workitem-detail-fulltext>
                        <div className="font-medium">全文</div>
                        <div className="max-h-60 min-w-0 overflow-y-auto rounded-md border border-border bg-background/60 px-2 py-1.5">
                            {fullText === '' ? (
                                <span className="text-muted-foreground">（空）</span>
                            ) : (
                                <Markdown text={fullText} />
                            )}
                        </div>
                    </section>
                ) : null}

                {detail !== null ? (
                    <div className="flex min-w-0 flex-col gap-2" data-workitem-detail-output>
                        <section className="flex min-w-0 flex-col gap-1">
                            <div className="font-medium">deliverable（交付）</div>
                            {deliverable === '' ? (
                                <div className="text-muted-foreground">（worker 还没写 deliverable）</div>
                            ) : (
                                <pre className="max-h-40 min-w-0 overflow-auto whitespace-pre-wrap break-words rounded-md border border-border bg-background/60 px-2 py-1.5 font-mono text-xs">
                                    {deliverable}
                                </pre>
                            )}
                        </section>
                        <section className="flex min-w-0 flex-col gap-1">
                            <div className="font-medium">receipt（回执）</div>
                            {receipt === '' ? (
                                <div className="text-muted-foreground">（worker 还没写 receipt）</div>
                            ) : (
                                <pre className="max-h-40 min-w-0 overflow-auto whitespace-pre-wrap break-words rounded-md border border-border bg-background/60 px-2 py-1.5 font-mono text-xs">
                                    {receipt}
                                </pre>
                            )}
                        </section>
                    </div>
                ) : null}

                {decisions.length > 0 ? (
                    <section className="flex min-w-0 flex-col gap-1">
                        <div className="font-medium">决策（{decisions.length}）</div>
                        <ul className="flex min-w-0 flex-col gap-1">
                            {decisions.map((entry, index) => (
                                <li
                                    key={`d-${entry.seq ?? index}`}
                                    className="break-words rounded border border-border px-2 py-1"
                                >
                                    {entry.text}
                                </li>
                            ))}
                        </ul>
                    </section>
                ) : null}

                {notes.length > 0 ? (
                    <section className="flex min-w-0 flex-col gap-1">
                        <div className="font-medium">过程记录（{notes.length}）</div>
                        <ul className="flex min-w-0 flex-col gap-1">
                            {notes.map((entry, index) => (
                                <li
                                    key={`n-${entry.seq ?? index}`}
                                    className="break-words rounded border border-border px-2 py-1"
                                >
                                    <span className="mr-1 text-muted-foreground">{entry.kind ?? ''}</span>
                                    {entry.text}
                                </li>
                            ))}
                        </ul>
                    </section>
                ) : null}
            </div>
        </Modal>
    );
}
