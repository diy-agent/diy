// UsageView.tsx —— 用量花费看板（##49，2026-11-30）。
//
// 数据面只有一处：`diy2.usage.summary`（= entity-runtime 的 `usageSummary`，只读
// `turn_settlements.cost`，桶花费按写库时的 pricing 快照拆）—— 与 `diy2 usage summary`
// 命令**同一份数**，这里不做任何二次计算（不再乘价、不再估）。
//
// 口径（词表见 KB `kb/vocab.md`）：
//   · cost = 金额（USD）；usage = token 数量 —— 每个 token 值后面跟它自己的花费，不混着看
//   · 无价轮（`unpricedTurns`）不摊平进金额：没算出钱 ≠ 不要钱
//   · 没有 cacheReadTokens 的轮既不算钱也不计 token（2026-11-30 用户裁，数据已擦）

import { useCallback, useEffect, useMemo, useState } from 'react';

import { diy2, entityAddressOf, navigate, roomTitle, useRooms } from '@diy-agent/entity-chat';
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

/** 可排序的列（`key` 是桶名，按字符串排：天 / 模型 / 房间） */
type SortKey = 'key' | 'cost' | 'turns' | 'inputTokens' | 'outputTokens' | 'cacheReadTokens' | 'cacheWriteTokens';

const money = (value: number): string => `$${value.toFixed(4)}`;
const count = (value: number): string => value.toLocaleString('en-US');

/** 一个 token 桶：数量 + 它自己的花费（$ 在下一行，小一号） */
function TokenCell({ tokens, cost }: { tokens: number; cost: number }) {
    return (
        <div className="flex flex-col leading-tight">
            <span className="tabular-nums">{count(tokens)}</span>
            <span className="text-muted-foreground text-xs tabular-nums">{money(cost)}</span>
        </div>
    );
}

function SortableHead({
    label,
    column,
    sort,
    onSort,
    align = 'left',
}: {
    label: string;
    column: SortKey;
    sort: { key: SortKey; dir: 1 | -1 };
    onSort: (key: SortKey) => void;
    align?: 'left' | 'right';
}) {
    const active = sort.key === column;
    return (
        <TableHead className={align === 'right' ? 'text-right' : undefined}>
            <button
                type="button"
                className="hover:text-foreground inline-flex items-center gap-1"
                onClick={() => onSort(column)}
            >
                {label}
                <span className="text-muted-foreground text-xs">{active ? (sort.dir === 1 ? '↑' : '↓') : '↕'}</span>
            </button>
        </TableHead>
    );
}

export function UsageView() {
    const rooms = useRooms();
    const [groupBy, setGroupBy] = useState<GroupBy>('day');
    const [summary, setSummary] = useState<UsageSummaryPayload | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [sort, setSort] = useState<{ key: SortKey; dir: 1 | -1 }>({ key: 'cost', dir: -1 });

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
    const roomOf = useMemo(() => {
        const byId = new Map(rooms.map((room) => [room.id, room]));
        return (id: string): { name: string; exists: boolean } => {
            const room = byId.get(id);
            if (room === undefined) return { name: id.length > 12 ? `${id.slice(0, 8)}…` : id, exists: false };
            return { name: roomTitle(room), exists: true };
        };
    }, [rooms]);

    const onSort = useCallback((key: SortKey) => {
        setSort((current) => (current.key === key ? { key, dir: current.dir === 1 ? -1 : 1 } : { key, dir: -1 }));
    }, []);

    const buckets = useMemo(() => {
        const rows = [...(summary?.buckets ?? [])];
        const { key, dir } = sort;
        rows.sort((left, right) => {
            if (key === 'key') return left.key.localeCompare(right.key) * dir;
            return (left[key] - right[key]) * dir;
        });
        return rows;
    }, [summary, sort]);

    if (error !== null) {
        return <div className="wb-empty">用量花费读不出来：{error}</div>;
    }
    if (summary === null) {
        return <div className="wb-empty">读取中…</div>;
    }

    const total = summary.total;
    const openRoom = (id: string): void => {
        const room = rooms.find((item) => item.id === id);
        if (room !== undefined) navigate(entityAddressOf(room));
    };

    return (
        <div className="flex h-full flex-col gap-4 p-4">
            <div className="flex flex-wrap items-end justify-between gap-3">
                <div>
                    <div className="text-2xl font-semibold tabular-nums">{money(total.cost)}</div>
                    <div className="text-muted-foreground text-sm">
                        {count(total.turns)} 轮
                        {total.unpricedTurns > 0 ? ` · ${count(total.unpricedTurns)} 轮未计价` : ''}
                        {total.cacheWriteTokens === 0 ? ' · 缓存写：上游未提供' : ''}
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

            {buckets.length === 0 ? (
                <div className="wb-empty">还没有结算记录 —— 跑过带完整用量的轮次之后这里才有数。</div>
            ) : (
                <div className="min-h-0 flex-1 overflow-auto">
                    <Table>
                        <TableHeader>
                            <TableRow>
                                <SortableHead
                                    label={GROUPS.find((group) => group.id === groupBy)?.label ?? '维度'}
                                    column="key"
                                    sort={sort}
                                    onSort={onSort}
                                />
                                {groupBy === 'bot' ? <TableHead>所属房间</TableHead> : null}
                                <SortableHead label="花费" column="cost" sort={sort} onSort={onSort} />
                                <SortableHead label="轮次" column="turns" sort={sort} onSort={onSort} />
                                <SortableHead label="输入" column="inputTokens" sort={sort} onSort={onSort} />
                                <SortableHead label="输出" column="outputTokens" sort={sort} onSort={onSort} />
                                <SortableHead label="缓存读" column="cacheReadTokens" sort={sort} onSort={onSort} />
                                <SortableHead label="缓存写" column="cacheWriteTokens" sort={sort} onSort={onSort} />
                            </TableRow>
                        </TableHeader>
                        <TableBody>
                            {buckets.map((bucket) => (
                                <Row
                                    key={bucket.key}
                                    bucket={bucket}
                                    groupBy={groupBy}
                                    roomOf={roomOf}
                                    onOpenRoom={openRoom}
                                />
                            ))}
                        </TableBody>
                    </Table>
                </div>
            )}

            <p className="text-muted-foreground text-xs">
                与 <code>diy2 usage summary</code> 同一份数；金额来自写库时的计价快照（按桶拆分），这里不重新计价。
            </p>
        </div>
    );
}

function Row({
    bucket,
    groupBy,
    roomOf,
    onOpenRoom,
}: {
    bucket: UsageBucketPayload;
    groupBy: GroupBy;
    roomOf: (id: string) => { name: string; exists: boolean };
    onOpenRoom: (id: string) => void;
}) {
    const room = groupBy === 'room' ? roomOf(bucket.key) : undefined;
    const owner = bucket.roomId === undefined ? undefined : roomOf(bucket.roomId);

    return (
        <TableRow>
            <TableCell className="font-medium">
                {groupBy === 'room' ? (
                    room?.exists === true ? (
                        <button type="button" className="hover:underline" onClick={() => onOpenRoom(bucket.key)}>
                            {room.name}
                        </button>
                    ) : (
                        <span className="text-muted-foreground">{room?.name}</span>
                    )
                ) : (
                    bucket.key
                )}
            </TableCell>
            {groupBy === 'bot' ? (
                <TableCell>
                    {owner === undefined ? (
                        <span className="text-muted-foreground">—</span>
                    ) : owner.exists ? (
                        <button
                            type="button"
                            className="hover:underline"
                            onClick={() => {
                                if (bucket.roomId !== undefined) onOpenRoom(bucket.roomId);
                            }}
                        >
                            {owner.name}
                        </button>
                    ) : (
                        <span className="text-muted-foreground">{owner.name}</span>
                    )}
                </TableCell>
            ) : null}
            <TableCell className="tabular-nums">{money(bucket.cost)}</TableCell>
            <TableCell className="tabular-nums">
                {count(bucket.turns)}
                {bucket.unpricedTurns > 0 ? (
                    <span className="text-muted-foreground">（{count(bucket.unpricedTurns)} 未计价）</span>
                ) : null}
            </TableCell>
            <TableCell>
                <TokenCell tokens={bucket.inputTokens} cost={bucket.inputCost} />
            </TableCell>
            <TableCell>
                <TokenCell tokens={bucket.outputTokens} cost={bucket.outputCost} />
            </TableCell>
            <TableCell>
                <TokenCell tokens={bucket.cacheReadTokens} cost={bucket.cacheReadCost} />
            </TableCell>
            <TableCell>
                <TokenCell tokens={bucket.cacheWriteTokens} cost={bucket.cacheWriteCost} />
            </TableCell>
        </TableRow>
    );
}
