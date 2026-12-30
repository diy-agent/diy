// WorkItemDetailDialog.tsx —— 点「待我处理」里的一条 / 左栏 Works 卡片里的一条 → 看这条 WorkItem 全貌。
//
// 以前只有一行截断文本 + 验收/打回按钮，点不进去看详情（Work 页已删）。这个弹窗回答三件事：
//   · 全文（workItems.get 的 need.workitem，Markdown 渲染）；
//   · worker 写的 deliverable / receipt（workItems.storage 的原始行，库里真源，不加工）；
//   · 所属 Work（Work 页已删 / 去聚焦后不再有跳转按钮，只显示归属）。
import * as React from 'react';

import type { WorkItemPriority } from '@diy-agent/protocol';
import { Markdown, Modal, PriorityBadge, PrioritySelect, diy, useLedgerChange } from '@diy-agent/entity-chat';

export type WorkItemDetailRef = {
    workId: string;
    workTitle: string;
    workitemId: string;
    /** 已知的短标签（`#3 标题…`），用来先占位标题，详情回来前不至于空 */
    label?: string;
};

type DetailShape = {
    need?: { number?: number; workitem?: string; status?: string; priority?: WorkItemPriority };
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
    onChanged,
}: {
    target: WorkItemDetailRef;
    onClose: () => void;
    /** 改了优先级等字段后通知外层重拉（左栏卡片里的 Work 优先级随之刷新）；不传 = 不通知 */
    onChanged?: () => void;
}): React.JSX.Element {
    const { workId, workTitle, workitemId } = target;
    const [detail, setDetail] = React.useState<DetailShape | null>(null);
    const [raw, setRaw] = React.useState<Record<string, unknown> | null>(null);
    const [error, setError] = React.useState<string | null>(null);
    // 设完优先级后本地先盖住（不用为了一个 select 重拉整条详情）
    const [priorityOverride, setPriorityOverride] = React.useState<WorkItemPriority | null | undefined>(undefined);
    const [priorityBusy, setPriorityBusy] = React.useState(false);

    // 同一对话框里的请求防乱序：切条目 / 重拉时只让最新一次响应落地
    const requestSeq = React.useRef(0);
    const load = React.useCallback((): void => {
        const token = ++requestSeq.current;
        void Promise.all([
            diy.workItems.get(workId, workitemId) as Promise<DetailShape>,
            // storage 拉整张 work_items 原样表（含 deliverable / receipt 两列）—— 拿不到不算失败
            diy.workItems.storage(workId).catch(() => null),
        ])
            .then(([body, storage]) => {
                if (token !== requestSeq.current) return;
                setDetail(body);
                const rows =
                    (storage as unknown as { workItems?: Array<Record<string, unknown>> } | null)?.workItems ?? [];
                setRaw(rows.find((row) => row['id'] === workitemId) ?? null);
                setError(null);
            })
            .catch((cause: unknown) => {
                if (token === requestSeq.current) {
                    setError(cause instanceof Error ? cause.message : String(cause));
                }
            });
    }, [workId, workitemId]);

    React.useEffect(() => {
        setDetail(null);
        setRaw(null);
        setError(null);
        setPriorityOverride(undefined);
        load();
    }, [load]);
    // 账本 / 执行者变了（worker 写 deliverable / receipt、评审、人改正文）→ 弹窗不关也能看到新的
    useLedgerChange(workId, load);

    const fullText = detail?.need?.workitem ?? asText(raw?.['workitem']);
    const status = detail?.need?.status ?? asText(raw?.['status']);
    const number =
        detail?.need?.number ?? (typeof raw?.['number'] === 'number' ? (raw['number'] as number) : undefined);
    const deliverable = asText(raw?.['deliverable']);
    const receipt = asText(raw?.['receipt']);
    const decisions = detail?.decisions ?? [];
    const notes = detail?.notes ?? [];
    const rawPriority = raw?.['priority'];
    const priority: WorkItemPriority | null =
        priorityOverride !== undefined
            ? priorityOverride
            : (detail?.need?.priority ??
              (rawPriority === 'P0' || rawPriority === 'P1' || rawPriority === 'P2' || rawPriority === 'P3'
                  ? rawPriority
                  : null));

    const changePriority = (next: WorkItemPriority | null): void => {
        setError(null);
        setPriorityBusy(true);
        void diy.workItems
            .setPriority(workId, workitemId, next)
            .then((res) => {
                setPriorityOverride(res.priority);
                onChanged?.();
            })
            .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)))
            .finally(() => setPriorityBusy(false));
    };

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
                    {priority === null ? null : <PriorityBadge priority={priority} />}
                    <PrioritySelect
                        value={priority}
                        disabled={priorityBusy}
                        ariaLabel={`优先级：#${number === undefined ? workitemId : String(number)}`}
                        onChange={changePriority}
                    />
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
