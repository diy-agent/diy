// UnitRefChip —— markdown 里 `[标题](unit:ID)` 渲染成的 chip + 悬停卡片（2026-12-01）
//
// 用户 2026-12-01：「这些英文 key 没有和目标树展示有对应关系……没有 hover 卡片显示详细信息，
// 也无法导航」→ 方案 B：**仍是标准链接语法**（`[标题](unit:ID)`），只是 scheme 自定义，
// 由 react-markdown 的官方扩展点 `components.a` 接管成 chip（GitHub 的 `#123` 悬停卡也是同一思路）。
//
// 数据：卡片内容按需拉 `units.get`（打开悬停时才拉，不跟着每条消息轮询）。
//
// **不导航**（2026-12-12 用户：「始终保持一个聊天页面 view」）：以前点它会在中间对话区开一个
// `unit-detail` 的运行时 tab，那个机制已整套删掉（见 `@diy-agent/workbench-shell` 的 `ViewDef`）。
// 现在它只是一枚**带悬停卡片的标签**：悬停 / 聚焦看详情，要改就去左栏「目标」，正文这块不再长出 tab。
import * as React from 'react';

import { diy2 } from '../store';
import { useSelectedRoom } from '../store';
import { unitStatusMeta } from './unitStatus';

/** 需求首行截断 —— 没有 title 字段之后，指代用的短形态一律现截（2026-12-09） */
function shortRequirement(text: string, max = 24): string {
    const firstLine = (text.trim().split('\n')[0] ?? '').trim();
    return firstLine.length > max ? `${firstLine.slice(0, max)}…` : firstLine;
}

interface Detail {
    requirement: string;
    number: number;
    status: 'open' | 'closed';
    accept: string;
}

export function UnitRefChip({ unitId, label }: { unitId: string; label: React.ReactNode }): React.JSX.Element {
    const room = useSelectedRoom();
    const [detail, setDetail] = React.useState<Detail | null>(null);
    const [failed, setFailed] = React.useState(false);
    const [hover, setHover] = React.useState(false);

    const load = (): void => {
        if (detail !== null || failed || room === undefined) return;
        void diy2.units
            .get(room.id, unitId)
            .then((view) => {
                const need = view.need;
                setDetail({
                    requirement: need.requirement,
                    number: need.number,
                    status: need.status,
                    accept: need.accept,
                });
            })
            .catch(() => setFailed(true));
    };

    const shown = detail === null ? label : `#${detail.number} ${shortRequirement(detail.requirement)}`;

    // 悬停卡片自己画（不引 HoverCard：这版的 shadcn 面接的是 Base UI 的 PreviewCard，
    // 它的 Trigger 不接受 asChild —— 为一个 chip 去迁就那套 API 不值）。卡片是纯读数，不可点。
    // 不是 <button> 了：它没有任何点击动作，画成按钮就是在骗人（悬停卡片靠 hover / 聚焦触发，
    // `tabIndex` 保留给键盘用户把卡片叫出来 —— 与 tooltip trigger 的通行做法一致）。
    return (
        <span className="relative inline-block">
            <span
                tabIndex={0}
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
                title={failed ? `没有这条需求：${unitId}` : `需求 ${unitId}`}
                className="inline-flex cursor-help items-baseline gap-1 rounded-full border border-border bg-muted/60 px-1.5 py-0 text-xs leading-5 text-foreground hover:border-sky-500/50 hover:text-sky-500"
            >
                {detail !== null && (
                    <span className={`size-1.5 shrink-0 rounded-full ${unitStatusMeta(detail.status).dot}`} />
                )}
                <span className="min-w-0 truncate">{shown}</span>
            </span>
            {hover && (
                <span className="absolute left-0 top-full z-50 mt-1 block w-72 rounded-lg border border-border bg-popover p-2.5 text-left text-xs shadow-lg">
                    {detail === null ? (
                        <span className="text-muted-foreground">{failed ? `没有这条需求：${unitId}` : '读取中…'}</span>
                    ) : (
                        <span className="flex flex-col gap-1.5">
                            <span className="font-medium">
                                {`#${detail.number} ${shortRequirement(detail.requirement, 40)}`}
                            </span>
                            <span className="text-xs text-muted-foreground">
                                {unitStatusMeta(detail.status).label} · {unitId}
                            </span>
                            <span className="border-t border-border pt-1.5 text-xs">
                                {detail.accept.trim() === '' ? (
                                    <span className="text-amber-600">缺验收 —— 这条还没写「怎么算做完」</span>
                                ) : (
                                    <>
                                        <span className="text-muted-foreground">验收：</span>
                                        {detail.accept}
                                    </>
                                )}
                            </span>
                        </span>
                    )}
                </span>
            )}
        </span>
    );
}
