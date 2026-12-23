// LoopModesView.tsx —— 「设置 → Loop 模式」这一页（2026-12-19 u35）。
//
// 管理「Loop 工作模式」：一个模式 = 名称 + 一段工作模式文本（指挥 agent 在循环里怎么推进、
// 怎么用 loop_report 的 next 给出下一步指令）。底栏模式菜单 / `/loop:<id>` 可选到它们。
//
// 内置模式（open / dev-review）在代码里，只读展示（不能改 / 不能删）；自定义模式落
// `<home>/loop-modes.json`，增删改查走 `diy2.loopModes.*`。服务端写盘后同步进程内策略表，
// 已经在跑的房间下一次选择就生效（不用重启）。

import { diy2 } from '@diy-agent/entity-chat';
import type { LoopModeView } from '@diy-agent/chat-core';
import * as React from 'react';

import { Badge, Button, Card, Input, Textarea } from '@diy-agent/ui-shadcn';

export function LoopModesView() {
    const [modes, setModes] = React.useState<LoopModeView[]>([]);
    const [loaded, setLoaded] = React.useState(false);
    const [selectedId, setSelectedId] = React.useState<string | undefined>(undefined);
    const [creating, setCreating] = React.useState(false);
    const [name, setName] = React.useState('');
    const [text, setText] = React.useState('');
    const [note, setNote] = React.useState<string | undefined>(undefined);
    const [busy, setBusy] = React.useState(false);
    const [confirmDelete, setConfirmDelete] = React.useState(false);

    const selected = modes.find((mode) => mode.id === selectedId);
    const builtin = selected?.builtin === true;

    const applyModes = (next: LoopModeView[], pick?: string): void => {
        setModes(next);
        const target = pick ?? next[0]?.id;
        if (target !== undefined) {
            const mode = next.find((item) => item.id === target);
            setSelectedId(target);
            setCreating(false);
            setName(mode?.name ?? '');
            setText(mode?.text ?? '');
            setConfirmDelete(false);
        }
    };

    React.useEffect(() => {
        let alive = true;
        const api = diy2.loopModes;
        if (api === undefined) {
            setLoaded(true);
            return;
        }
        void api.list().then(
            (back) => {
                if (alive) applyModes(back.modes);
            },
            () => undefined,
        );
        if (alive) setLoaded(true);
        return () => {
            alive = false;
        };
    }, []);

    const reload = (): void => {
        const api = diy2.loopModes;
        if (api === undefined) return;
        void api.list().then(
            (back) => applyModes(back.modes, selectedId),
            (error: unknown) => setNote(error instanceof Error ? error.message : String(error)),
        );
    };

    const select = (mode: LoopModeView): void => {
        setSelectedId(mode.id);
        setCreating(false);
        setName(mode.name);
        setText(mode.text);
        setNote(undefined);
        setConfirmDelete(false);
    };

    const startCreate = (): void => {
        setCreating(true);
        setSelectedId(undefined);
        setName('');
        setText('');
        setNote(undefined);
        setConfirmDelete(false);
    };

    const save = (): void => {
        const api = diy2.loopModes;
        if (api === undefined) {
            setNote('这个服务端没有 loop 模式接口（旧版本）');
            return;
        }
        if (name.trim() === '' || text.trim() === '') {
            setNote('名称和模式文本都要填');
            return;
        }
        setBusy(true);
        setNote(undefined);
        const input = creating || selectedId === undefined ? { name, text } : { id: selectedId, name, text };
        void api.save(input).then(
            (back) => {
                applyModes(back.modes, back.mode.id);
                setNote(creating ? `已新建：${back.mode.name}` : `已保存：${back.mode.name}`);
                setBusy(false);
            },
            (error: unknown) => {
                setNote(error instanceof Error ? error.message : String(error));
                setBusy(false);
            },
        );
    };

    const remove = (): void => {
        const api = diy2.loopModes;
        if (api === undefined || selectedId === undefined || builtin) return;
        if (!confirmDelete) {
            setConfirmDelete(true);
            return;
        }
        setBusy(true);
        setNote(undefined);
        void api.remove(selectedId).then(
            (back) => {
                applyModes(back.modes);
                setNote(`已删除：${selected?.name ?? selectedId}`);
                setBusy(false);
            },
            (error: unknown) => {
                setNote(error instanceof Error ? error.message : String(error));
                setBusy(false);
            },
        );
    };

    const editable = creating || (selected !== undefined && !builtin);

    return (
        <div className="h-full min-h-0 overflow-auto p-4">
            <div className="max-w-4xl space-y-3">
                <div>
                    <h2 className="text-sm font-semibold text-foreground">Loop 模式</h2>
                    <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                        工作模式文本：Loop 模式下每轮附加给 agent 的策略文本，指挥它怎么推进、怎么用{' '}
                        <code className="font-mono">loop_report</code>（
                        <code className="font-mono">next</code> = 给下一轮的指令）。底栏「对话模式」菜单里可选它们。
                    </p>
                </div>

                <div className="flex min-h-64 gap-3">
                    <Card className="w-64 shrink-0 space-y-1 overflow-auto p-2">
                        <div className="flex items-center justify-between px-1 pb-1">
                            <span className="text-xs font-medium text-muted-foreground">模式清单</span>
                            <Button size="xs" variant="outline" disabled={!loaded || busy} onClick={startCreate}>
                                新建
                            </Button>
                        </div>
                        {!loaded ? (
                            <p className="px-1 text-xs text-muted-foreground">加载中…</p>
                        ) : modes.length === 0 ? (
                            <p className="px-1 text-xs text-muted-foreground">还没有模式</p>
                        ) : (
                            modes.map((mode) => {
                                const active = !creating && mode.id === selectedId;
                                return (
                                    <button
                                        key={mode.id}
                                        type="button"
                                        onClick={() => select(mode)}
                                        className={`flex w-full items-center justify-between gap-1 rounded px-2 py-1 text-left text-xs ${
                                            active ? 'bg-primary/20 font-medium ring-1 ring-primary/40' : 'hover:bg-muted/60'
                                        }`}
                                    >
                                        <span className="min-w-0 flex-1 truncate">{mode.name}</span>
                                        {mode.builtin === true ? (
                                            <Badge variant="secondary">内置</Badge>
                                        ) : null}
                                    </button>
                                );
                            })
                        )}
                    </Card>

                    <Card className="min-w-0 flex-1 space-y-3 p-3">
                        {creating ? (
                            <p className="text-xs text-muted-foreground">新建工作模式</p>
                        ) : selected === undefined ? (
                            <p className="text-xs text-muted-foreground">左侧选一个模式，或点「新建」。</p>
                        ) : null}

                        <div className="space-y-1">
                            <label className="text-xs text-muted-foreground">名称</label>
                            <Input
                                value={name}
                                disabled={!editable || busy}
                                placeholder="比如：研究模式 / 评审模式"
                                onChange={(event) => setName(event.target.value)}
                            />
                        </div>

                        <div className="space-y-1">
                            <label className="text-xs text-muted-foreground">工作模式文本</label>
                            <Textarea
                                value={text}
                                disabled={!editable || busy}
                                rows={14}
                                placeholder={
                                    creating
                                        ? '每轮附加给 agent 的策略文本：怎么推进、什么时候调 loop_report、next 里写什么…'
                                        : undefined
                                }
                                className="min-h-56 font-mono text-xs leading-relaxed"
                                onChange={(event) => setText(event.target.value)}
                            />
                            {builtin && selected?.desc !== undefined && selected.desc !== '' ? (
                                <p className="text-xs text-muted-foreground">{selected.desc}</p>
                            ) : null}
                            {builtin ? (
                                <p className="text-xs text-muted-foreground">内置模式不可修改 / 删除。</p>
                            ) : selected !== undefined ? (
                                <p className="text-xs text-muted-foreground">
                                    id：<code className="font-mono">{selected.id}</code>（也可用{' '}
                                    <code className="font-mono">/loop:{selected.id}</code> 起循环）
                                </p>
                            ) : null}
                        </div>

                        <div className="flex items-center gap-1.5 border-t border-border pt-3">
                            <Button size="xs" disabled={!editable || busy} onClick={save}>
                                保存
                            </Button>
                            {!creating && selected !== undefined && !builtin ? (
                                <Button
                                    size="xs"
                                    variant="outline"
                                    disabled={busy}
                                    onClick={remove}
                                    className="text-muted-foreground"
                                >
                                    {confirmDelete ? '再点一次确认删除' : '删除'}
                                </Button>
                            ) : null}
                            <Button
                                size="xs"
                                variant="ghost"
                                disabled={busy}
                                onClick={reload}
                                className="text-muted-foreground"
                            >
                                刷新
                            </Button>
                        </div>
                        <p className="text-xs leading-relaxed text-muted-foreground">
                            自定义模式落盘 <code className="font-mono">loop-modes.json</code>，重启仍生效；改动立刻可用于新循环。
                        </p>
                        {note === undefined ? null : <p className="text-xs text-muted-foreground">{note}</p>}
                    </Card>
                </div>
            </div>
        </div>
    );
}
