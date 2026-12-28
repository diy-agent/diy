// WorkEventCards.tsx —— 对话流里的「工作事件卡」（批 15 / lab 实验 C）。
//
// 渲染位置：ChatViewSurface 的消息流末尾（MessageList 之后的注入项）。
// 数据：聚焦 Work 的最近 journal 事件（`diy.journal.list(workId, 6)`），
// 点卡 → 跳到 Work 页（`workAddressOf(workId)`）。

import * as React from 'react';

import { diy } from '../store';
import { focusWorkOf, type Chat } from '../model';
import { actions } from '../store';

type JournalRow = { seq?: number; kind?: string; text?: string; at?: number };

function fmtTime(at: unknown): string {
    if (typeof at !== 'number') return '';
    const d = new Date(at);
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function WorkEventCards({ chat }: { chat: Chat }): React.JSX.Element | null {
    const focus = focusWorkOf(chat);
    const workId = focus?.id;
    const [rows, setRows] = React.useState<JournalRow[] | null>(null);
    const [open, setOpen] = React.useState(true);

    React.useEffect(() => {
        if (workId === undefined) {
            setRows(null);
            return;
        }
        let alive = true;
        void diy.journal
            .list(workId, 6)
            .then((res) => {
                if (alive) setRows((res.entries ?? []) as unknown as JournalRow[]);
            })
            .catch(() => {
                if (alive) setRows([]);
            });
        return () => {
            alive = false;
        };
    }, [workId]);

    if (focus === undefined || rows === null || rows.length === 0) return null;
    const list = [...rows].reverse();
    return (
        <div className="flex flex-col gap-1" data-work-event-cards>
            <div className="flex items-center gap-2 text-[11px] text-muted-foreground">
                <span className="rounded-full border border-border px-1.5">工作事件</span>
                <span>#{focus.number} {focus.title}</span>
                <button
                    type="button"
                    className="ml-auto text-[11px] text-muted-foreground underline-offset-2 hover:underline"
                    onClick={() => setOpen((v) => !v)}
                >
                    {open ? '收起 ▾' : '展开 ▸'}
                </button>
            </div>
            {open
                ? list.map((row) => (
                      <button
                          key={row.seq}
                          type="button"
                          className="w-full max-w-2xl rounded-lg border border-dashed border-border bg-card/60 px-3 py-1.5 text-left text-xs hover:bg-accent"
                          title={row.text ?? ''}
                          onClick={() => {
                              if (workId !== undefined) actions.select(workId);
                          }}
                      >
                          <span className="mr-1.5 inline-block rounded border border-border px-1 text-[10px] text-muted-foreground">
                              {row.kind ?? 'log'}
                          </span>
                          <span className="mr-1.5 text-[10px] tabular-nums text-muted-foreground">
                              {fmtTime(row.at)}
                          </span>
                          <span className="break-words">{row.text ?? ''}</span>
                      </button>
                  ))
                : null}
        </div>
    );
}
