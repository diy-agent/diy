// WorkItemRefChip —— markdown 里 `[标题](workitem:ID)` 渲染成的 chip + 悬停卡片（2026-12-01）
//
// 用户 2026-12-01：「这些英文 key 没有和目标树展示有对应关系……没有 hover 卡片显示详细信息，
// 也无法导航」→ 方案 B：**仍是标准链接语法**（`[标题](workitem:ID)`），只是 scheme 自定义，
// 由 react-markdown 的官方扩展点 `components.a` 接管成 chip（GitHub 的 `#123` 悬停卡也是同一思路）。
//
// 数据：卡片内容按需拉 `workItems.get`（打开悬停时才拉，不跟着每条消息轮询）。
//
// **不导航**（2026-12-12 用户：「始终保持一个聊天页面 view」）：以前点它会在中间对话区开一个
// `workitem-detail` 的运行时 tab，那个机制已整套删掉（见 `@diy-agent/workbench-shell` 的 `ViewDef`）。
// 现在它只是一枚**带悬停卡片的标签**：悬停 / 聚焦看详情，要改就去左栏「目标」，正文这块不再长出 tab。
import * as React from 'react';

import { mentionLabelOf, parseWorkItemRefId } from '@diy-agent/chat-core';

import { locateWorkItem } from '../workItemLocate';
import { diy } from '../store';
import { useSelectedChat } from '../store';
import { workItemStatusMeta } from './workItemStatus';

/** WorkItem首行截断 —— 没有 title 字段之后，指代用的短形态一律现截（2026-12-09） */
function shortWorkItem(text: string, max: number): string {
    const firstLine = (text.trim().split('\n')[0] ?? '').trim();
    return firstLine.length > max ? `${firstLine.slice(0, max)}…` : firstLine;
}

interface Detail {
    workitem: string;
    number: number;
    status: 'open' | 'done' | 'closed';
}

export function WorkItemRefChip({
    workItemId,
    label,
}: {
    workItemId: string;
    label: React.ReactNode;
}): React.JSX.Element {
    const chat = useSelectedChat();
    const [detail, setDetail] = React.useState<Detail | null>(null);
    const [failed, setFailed] = React.useState(false);
    const [hover, setHover] = React.useState(false);
    // #312 u4：跨 Work 引用是组合 id（`<workId>::<workItemId>`）；老引用（裸 id）仍按当前房（task 房）查
    const parsedRef = parseWorkItemRefId(workItemId);
    const lookupWorkId = parsedRef?.workId ?? chat?.id ?? '';
    const rawItemId = parsedRef?.workItemId ?? workItemId;

    const load = (): void => {
        if (detail !== null || failed || lookupWorkId === '') return;
        void diy.workItems
            .get(lookupWorkId, rawItemId)
            .then((view) => {
                const need = view.need;
                setDetail({ workitem: need.workitem, number: need.number, status: need.status });
            })
            .catch(() => setFailed(true));
    };

    const crumbOf = (number: number): string =>
        mentionLabelOf({ kind: 'workitem', name: String(number), number });
    // 2027-01-01 u4：chip 显示保持传入的 label（`#312.1` / `#W3`）—— 加载详情后不再用旧 `#Wn` 盖掉它
    const labelText = typeof label === 'string' && label.trim() !== '' ? label : undefined;
    const shown = label;

    // 悬停卡片自己画（不引 HoverCard：这版的 shadcn 面接的是 Base UI 的 PreviewCard，
    // 它的 Trigger 不接受 asChild —— 为一个 chip 去迁就那套 API 不值）。卡片是纯读数，不可点。
    // 不是 <button> 了：它没有任何点击动作，画成按钮就是在骗人（悬停卡片靠 hover / 聚焦触发，
    // `tabIndex` 保留给键盘用户把卡片叫出来 —— 与 tooltip trigger 的通行做法一致）。
    return (
        <span className="relative inline-block">
            <span
                tabIndex={0}
                role="button"
                onClick={() => locateWorkItem(rawItemId)}
                onKeyDown={(event) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault();
                        locateWorkItem(rawItemId);
                    }
                }}
                onMouseEnter={() => {
                    setHover(true);
                    load();
                }}
                onMouseLeave={() => setHover(false)}
                onFocus={() => {
                    setHover(true);
                    load();
                }}
                onBlur={() => setHover(false)}
                title={failed ? `没有这条WorkItem：${rawItemId}` : '点击在左栏定位这条WorkItem'}
                className="inline-flex cursor-pointer items-baseline gap-1 rounded-full border border-border bg-muted/60 px-1.5 py-0 text-xs leading-5 text-foreground hover:border-sky-500/50 hover:text-sky-500"
            >
                {detail !== null && (
                    <span
                        className={`size-1.5 shrink-0 rounded-full ${workItemStatusMeta(detail.status, false).dot}`}
                    />
                )}
                <span className="min-w-0 truncate">{shown}</span>
            </span>
            {hover && (
                <span className="absolute left-0 top-full z-50 mt-1 block w-72 rounded-lg border border-border bg-popover p-2.5 text-left text-xs shadow-lg">
                    {detail === null ? (
                        <span className="text-muted-foreground">
                            {failed ? `没有这条WorkItem：${rawItemId}` : '读取中…'}
                        </span>
                    ) : (
                        <span className="flex flex-col gap-1.5">
                            <span className="font-medium">
                                {`${labelText ?? crumbOf(detail.number)} ${shortWorkItem(detail.workitem, 40)}`}
                            </span>
                            <span className="text-xs text-muted-foreground">
                                {workItemStatusMeta(detail.status, false).label}
                                {labelText === undefined ? ` · #W${detail.number}` : ''}
                            </span>
                        </span>
                    )}
                </span>
            )}
        </span>
    );
}
