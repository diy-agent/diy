// UsageView.tsx —— 用量花费看板（##49，2026-11-30）。
//
// 数据面只有一处：`diy2.usage.summary`（= entity-runtime 的 `usageSummary`，只读
// `turn_settlements.cost`）—— 与 `diy2 usage summary` 命令**同一份数**，这里不做任何
// 二次计算（不再乘价、不再估）。界面上出现两个数对不上，答案永远该是「去查那个聚合函数」。
//
// 口径（词表见 KB `kb/vocab.md`）：
//   · cost = 金额（USD）；usage = token 数量 —— 两列分开，不合并成「花了多少 token」
//   · 无价轮（`unpricedTurns`）不摊平进金额：314 轮没算出钱 ≠ 314 轮不要钱
//   · 没有 cacheReadTokens 的轮不算钱（2026-11-30 用户裁），它们只计 token 与「未计价」

import { useCallback, useEffect, useMemo, useState } from 'react';

import { diy2, roomTitle, useRooms } from '@diy-agent/entity-chat';
import type { UsageBucketPayload, UsageSummaryPayload } from '@diy-agent/chat-transport-rpc';
import {
    Table,
    TableBody,
    TableCell,
    TableHead,
    TableHeader,
    TableRow,
    Tabs,
    TabsList,
    TabsTrigger,
} from '@diy-agent/ui-shadcn';

const GROUPS = [
    { id: 'day', label: '按天' },
    { id: 'model', label: '按模型' },
    { id: 'room', label: '按房间' },
    { id: 'bot', label: '按 bot' },
] as const;

type GroupBy = (typeof GROUPS)[number]['id'];

const money = (value: number): string => `$${value.toFixed(4)}`;
const count = (value: number): string => value.toLocaleString('en-US');

/** 一行 = 一个桶（天 / 模型 / 房间 / bot） */
function Row({ bucket, label }: { bucket: UsageBucketPayload; label: string }) {
    return (
        <TableRow>
            <TableCell className="font-medium">{label}</TableCell>
            <TableCell className="tabular-nums">{money(bucket.cost)}</TableCell>
            <TableCell className="tabular-nums">
                {count(bucket.turns)}
                {bucket.unpricedTurns > 0 ? (
                    <span className="text-muted-foreground">（{count(bucket.unpricedTurns)} 未计价）</span>
                ) : null}
            </TableCell>
            <TableCell className="tabular-nums">{count(bucket.inputTokens)}</TableCell>
            <TableCell className="tabular-nums">{count(bucket.outputTokens)}</TableCell>
            <TableCell className="tabular-nums">{count(bucket.cacheReadTokens)}</TableCell>
        </TableRow>
    );
}

export function UsageView() {
    const rooms = useRooms();
    const [groupBy, setGroupBy] = useState<GroupBy>('day');
    const [summary, setSummary] = useState<UsageSummaryPayload | null>(null);
    const [error, setError] = useState<string | null>(null);

    const load = useCallback(async (by: GroupBy) => {
        try {
            setError(null);
            setSummary(await diy2.usage.summary({ groupBy: by }));
        } catch (cause) {
            setSummary(null);
            setError(cause instanceof Error ? cause.message : String(cause));
        }
    }, []);

    useEffect(() => {
        void load(groupBy);
    }, [groupBy, load]);

    // 房间维度：id 认不出人，映射成房间名（查不到就退回短 id —— 删掉的房间仍然有账）
    const roomName = useMemo(() => {
        const names = new Map(rooms.map((room) => [room.id, roomTitle(room)]));
        return (id: string): string => names.get(id) ?? (id.length > 12 ? `${id.slice(0, 8)}…` : id);
    }, [rooms]);

    const labelOf = (key: string): string => (groupBy === 'room' ? roomName(key) : key);

    if (error !== null) {
        return <div className="wb-empty">用量花费读不出来：{error}</div>;
    }
    if (summary === null) {
        return <div className="wb-empty">读取中…</div>;
    }

    const total = summary.total;
    return (
        <div className="flex h-full flex-col gap-4 p-4">
            <div className="flex flex-wrap items-end justify-between gap-3">
                <div>
                    <div className="text-2xl font-semibold tabular-nums">{money(total.cost)}</div>
                    <div className="text-muted-foreground text-sm">
                        {count(total.turns)} 轮
                        {total.unpricedTurns > 0 ? ` · ${count(total.unpricedTurns)} 轮未计价（只计 token）` : ''}
                    </div>
                </div>
                <Tabs value={groupBy} onValueChange={(value) => setGroupBy(value as GroupBy)}>
                    <TabsList>
                        {GROUPS.map((group) => (
                            <TabsTrigger key={group.id} value={group.id}>
                                {group.label}
                            </TabsTrigger>
                        ))}
                    </TabsList>
                </Tabs>
            </div>

            {summary.buckets.length === 0 ? (
                <div className="wb-empty">还没有结算记录 —— 跑过带用量的轮次之后这里才有数。</div>
            ) : (
                <div className="min-h-0 flex-1 overflow-auto">
                    <Table>
                        <TableHeader>
                            <TableRow>
                                <TableHead>{GROUPS.find((group) => group.id === groupBy)?.label ?? '维度'}</TableHead>
                                <TableHead>花费</TableHead>
                                <TableHead>轮次</TableHead>
                                <TableHead>输入</TableHead>
                                <TableHead>输出</TableHead>
                                <TableHead>缓存读</TableHead>
                            </TableRow>
                        </TableHeader>
                        <TableBody>
                            {summary.buckets.map((bucket) => (
                                <Row key={bucket.key} bucket={bucket} label={labelOf(bucket.key)} />
                            ))}
                        </TableBody>
                    </Table>
                </div>
            )}

            <p className="text-muted-foreground text-xs">
                与 <code>diy2 usage summary</code> 同一份数；金额来自写库时的计价快照，这里不重新计价。
            </p>
        </div>
    );
}
