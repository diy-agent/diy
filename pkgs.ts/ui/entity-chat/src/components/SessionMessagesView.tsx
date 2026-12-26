// SessionMessagesView —— 聊天页「原始消息」视图（2026-12-20 u37）
//
// 用户：「还有很多在回复工具间发送的格式化 yaml 消息，你看在哪里加方便的看原始消息比较好」
// → 就在会话区加一个页签（对话 / 执行 / debug / 下次请求 / **原始消息**）：
//   按轮列出**模型真正读到的每一条 message**（agent_session_messages 原文）——
//   `vars:` 增量、`notify:` 事件、`chat:` 发言、工具调用 / 结果、reasoning 都在里面。
//   2026-12-23 用户：wire 是紧凑 JSON（省 token），但页面默认翻成 **YAML**（多行文本块标量 `|`）
//   方便看；右上角可切「JSON（模型原样）」看真正发出去的字节。
//
// 数据走 `chat.sessionMessages`（只读、按轮取最近 N 轮）；轮数 / 是否含已折叠可切。

import * as React from 'react';

import { Button } from '@diy-agent/ui-shadcn';

import { CopyButton } from './CopyButton';
import { toYamlText } from '../lib/yaml';
import { diy2 } from '../store';

/** 与 `chat.sessionMessages` 回包同形（`@diy-agent/entity-runtime` 的 HistoryRawMessageRow） */
interface SessionRawMessageRow {
    seq: number;
    turn: number | null;
    at: number;
    kind: string;
    role: string;
    retired?: boolean;
    content: string;
    raw: string;
    envelope?: unknown;
    origin?: string;
}

interface SessionRawMessagesResult {
    id: string;
    botId?: string;
    turns: number[];
    rows: SessionRawMessageRow[];
}

const TURN_CHOICES = [1, 3, 10] as const;

function clockOf(at: number): string {
    const date = new Date(at);
    if (Number.isNaN(date.getTime())) return '';
    return date.toLocaleTimeString('zh-CN', { hour12: false });
}

/** 这条消息是什么（按信封顶层键 / role 给一个人话标签；纯展示，不改原文） */
export function labelOf(row: SessionRawMessageRow): string {
    const text = row.content.trimStart();
    // 现行形态：紧凑 JSON 信封（看顶层键）
    if (text.startsWith('{')) {
        try {
            const v = JSON.parse(text) as unknown;
            if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
                const obj = v as Record<string, unknown>;
                if ('chat' in obj) return 'chat 发言';
                if ('notify' in obj) return 'notify 事件';
                if ('help' in obj) return 'system 信封'; // help+vars 合一份 → 先认 system
                if ('updates' in obj) return 'updates 增量';
                if ('vars' in obj) return 'vars 增量';
            }
        } catch {
            /* 不是 JSON（用户正文）→ 往下走 */
        }
    }
    // legacy 形态：YAML 信封（存量历史里还有）
    if (text.startsWith('vars:')) return 'vars 增量';
    if (text.startsWith('notify:')) return 'notify 事件';
    if (text.startsWith('chat:')) return 'chat 发言';
    if (row.role === 'tool') return '工具结果';
    if (row.role === 'assistant') return 'assistant';
    if (row.role === 'system') return 'system';
    if (row.role === 'user') return 'user';
    return row.role;
}

/**
 * 模型原文（紧凑 JSON 信封）→ 给人看的 YAML（多行文本用块标量 `|`）；解析不了（裸文本 / 老 YAML）→ 原样。
 *
 * 2026-12-23 用户：wire 用紧凑 JSON 省 token，但页面翻译成 YAML 方便看，可以附带 JSON（模型原样）视图。
 */
export function yamlViewOf(content: string): string {
    const t = content.trim();
    if (!t.startsWith('{')) return content;
    try {
        const v = JSON.parse(t) as unknown;
        if (v === null || typeof v !== 'object' || Array.isArray(v)) return content;
        return toYamlText(v);
    } catch {
        return content;
    }
}

/** 原始消息的显示形态：YAML（人看，缺省）/ JSON（模型原样） */
type ViewMode = 'yaml' | 'json';

export function SessionMessagesView({ chatId }: { chatId: string }): React.JSX.Element {
    const [turns, setTurns] = React.useState<(typeof TURN_CHOICES)[number]>(3);
    const [includeRetired, setIncludeRetired] = React.useState(false);
    /** 视图：缺省 YAML（人看）；可切到 JSON（模型真正收到的紧凑原文） */
    const [view, setView] = React.useState<ViewMode>('yaml');
    const [tick, setTick] = React.useState(0);
    const [loaded, setLoaded] = React.useState<{ chatId: string; result: SessionRawMessagesResult } | undefined>();
    const [error, setError] = React.useState<{ chatId: string; message: string } | undefined>();

    React.useEffect(() => {
        let alive = true;
        void diy2.chat
            .sessionMessages({ id: chatId, turns, includeRetired })
            .then((value) => {
                if (!alive) return;
                setLoaded({ chatId, result: value as SessionRawMessagesResult });
                setError(undefined);
            })
            .catch((cause: unknown) => {
                if (alive) setError({ chatId, message: cause instanceof Error ? cause.message : String(cause) });
            });
        return () => {
            alive = false;
        };
    }, [chatId, turns, includeRetired, tick]);

    const result = loaded?.chatId === chatId ? loaded.result : undefined;
    const errorMessage = error?.chatId === chatId ? error.message : undefined;

    // 按轮分组（turns 升序；没有 turn 的行归到「无轮次」）
    const groups = React.useMemo(() => {
        const map = new Map<number | null, SessionRawMessageRow[]>();
        for (const row of result?.rows ?? []) {
            const list = map.get(row.turn) ?? [];
            list.push(row);
            map.set(row.turn, list);
        }
        return [...map.entries()];
    }, [result]);

    return (
        // h-full 跟 NextRequestView 同因：宿主 content 包装是普通 div，flex-1 撑不出滚动视口
        <div className="flex h-full min-h-0 flex-col p-2">
            <div className="flex shrink-0 flex-wrap items-center gap-2 pb-1.5 text-xs text-muted-foreground">
                <span className="font-medium text-foreground">模型收到的原始消息</span>
                <span>
                    {result === undefined
                        ? '读取中…'
                        : `${String(result.rows.length)} 条 · 最近 ${String(turns)} 轮`}
                </span>
                <span className="ml-auto flex items-center gap-1">
                    {TURN_CHOICES.map((choice) => (
                        <Button
                            key={choice}
                            type="button"
                            variant="ghost"
                            size="xs"
                            aria-pressed={turns === choice}
                            className={turns === choice ? 'bg-accent text-foreground' : 'text-muted-foreground'}
                            onClick={() => setTurns(choice)}
                        >
                            最近 {choice} 轮
                        </Button>
                    ))}
                    <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        aria-pressed={includeRetired}
                        className={includeRetired ? 'bg-accent text-foreground' : 'text-muted-foreground'}
                        onClick={() => setIncludeRetired((value) => !value)}
                    >
                        含已折叠
                    </Button>
                    <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        aria-pressed={view === 'yaml'}
                        className={view === 'yaml' ? 'bg-accent text-foreground' : 'text-muted-foreground'}
                        onClick={() => setView('yaml')}
                    >
                        YAML
                    </Button>
                    <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        aria-pressed={view === 'json'}
                        className={view === 'json' ? 'bg-accent text-foreground' : 'text-muted-foreground'}
                        onClick={() => setView('json')}
                    >
                        JSON（模型原样）
                    </Button>
                    <Button type="button" variant="ghost" size="xs" onClick={() => setTick((value) => value + 1)}>
                        刷新
                    </Button>
                </span>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto pr-1">
                {errorMessage !== undefined ? (
                    <div className="p-2 text-xs text-destructive">{errorMessage}</div>
                ) : result === undefined ? (
                    <div className="p-2 text-xs text-muted-foreground">读取中…</div>
                ) : result.rows.length === 0 ? (
                    <div className="p-2 text-xs text-muted-foreground">这几轮没有原始消息（房间还没跑过，或会话还没开始）。</div>
                ) : (
                    <div className="space-y-3">
                        {groups.map(([turn, rows]) => (
                            <div key={turn === null ? 'no-turn' : String(turn)} className="space-y-1.5">
                                <div className="text-xs font-medium text-foreground">
                                    第 {turn === null ? '—' : String(turn)} 轮
                                    <span className="ml-1 font-normal text-muted-foreground">
                                        （{String(rows.length)} 条）
                                    </span>
                                </div>
                                {rows.map((row) => {
                                    const shown = view === 'json' ? row.content : yamlViewOf(row.content);
                                    return (
                                    <div
                                        key={`${String(row.seq)}-${row.role}`}
                                        data-session-message-seq={row.seq}
                                        className="rounded-md border border-border/60 p-2"
                                    >
                                        <div className="flex items-center gap-2 pb-1 text-xs">
                                            <span className="rounded bg-muted px-1 py-0.5 font-mono font-medium text-foreground">
                                                {row.role}
                                            </span>
                                            <span className="text-muted-foreground">{labelOf(row)}</span>
                                            <span className="font-mono tabular-nums text-muted-foreground">
                                                #{String(row.seq)}
                                            </span>
                                            <span className="text-muted-foreground">{clockOf(row.at)}</span>
                                            {row.retired === true ? (
                                                <span className="text-muted-foreground">已折叠</span>
                                            ) : null}
                                            <span className="ml-auto">
                                                <CopyButton text={shown} title="复制这条原始消息" />
                                            </span>
                                        </div>
                                        <pre className="max-h-80 overflow-auto rounded-md bg-background/60 p-2 font-mono text-xs whitespace-pre-wrap break-words text-foreground/90">
                                            {shown}
                                        </pre>
                                    </div>
                                    );
                                })}
                            </div>
                        ))}
                    </div>
                )}
            </div>
        </div>
    );
}
