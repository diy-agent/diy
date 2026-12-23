// FlowTemplatesView.tsx —— 「设置 → flow 模板」这一页（批 22，2026-12-23）。
//
// 管理：全局 flow 模板（按 scope 分组：开发 / 金融…）+ 批次类型（类型绑定默认 flow）。
// 内置：类型 dev / bug / chat 不可删；示范 flow 模板 dev / bug 可改、不可删，可恢复默认。
// 改模板后已开批**跟随最新模板**（批上只存打勾态，不存步骤快照）。
// 落盘 `<home>/flows.json`，写方法走 `diy2.flows.*`（每个写方法回整张配置）。

import { diy2 } from '@diy-agent/entity-chat';
import type { BatchTypeDef, FlowDef, FlowStepDef, FlowsConfig } from '@diy-agent/protocol';
import * as React from 'react';

import {
    Badge,
    Button,
    Card,
    Input,
    Select,
    SelectContent,
    SelectItem,
    SelectTrigger,
    SelectValue,
} from '@diy-agent/ui-shadcn';
import { useSemanticView, type SemanticNode } from '@diy-agent/workbench-shell';

const NO_FLOW = '__none__';

interface StepDraft {
    id: string;
    title: string;
    hint: string;
}

function stepsOf(flow: FlowDef | undefined): StepDraft[] {
    return (flow?.steps ?? []).map((step) => ({ id: step.id, title: step.title, hint: step.hint ?? '' }));
}

export function FlowTemplatesView() {
    const [config, setConfig] = React.useState<FlowsConfig | null>(null);
    const [loaded, setLoaded] = React.useState(false);
    const [selectedFlowId, setSelectedFlowId] = React.useState<string | undefined>(undefined);
    const [creating, setCreating] = React.useState(false);
    const [name, setName] = React.useState('');
    const [scope, setScope] = React.useState('dev');
    const [steps, setSteps] = React.useState<StepDraft[]>([]);
    const [note, setNote] = React.useState<string | undefined>(undefined);
    const [busy, setBusy] = React.useState(false);
    const [confirmDelete, setConfirmDelete] = React.useState(false);

    const applyFlowDraft = (next: FlowsConfig, pick?: string): void => {
        setSelectedFlowId(pick);
        const flow = pick === undefined ? undefined : next.flows.find((item) => item.id === pick);
        setName(flow?.name ?? '');
        setScope(flow?.scope ?? next.scopes[0]?.id ?? 'dev');
        setSteps(stepsOf(flow));
        setConfirmDelete(false);
    };

    const applyConfig = (next: FlowsConfig, pick?: string): void => {
        setConfig(next);
        // pick / 当前选中已不在配置里（如刚删掉）→ 落到剩下的第一个（别停在悬空 id 上）
        const wanted = pick ?? selectedFlowId;
        const target =
            wanted !== undefined && next.flows.some((flow) => flow.id === wanted) ? wanted : next.flows[0]?.id;
        applyFlowDraft(next, target);
        setCreating(false);
    };

    React.useEffect(() => {
        let alive = true;
        const api = diy2.flows;
        if (api === undefined) {
            setLoaded(true);
            return;
        }
        void api.list().then(
            (next) => {
                if (alive) applyConfig(next);
            },
            () => undefined,
        );
        if (alive) setLoaded(true);
        return () => {
            alive = false;
        };
    }, []);

    const fail = (error: unknown): void => {
        setNote(error instanceof Error ? error.message : String(error));
        setBusy(false);
    };

    const run = (promise: Promise<FlowsConfig>, pick?: string, okNote?: string): void => {
        setBusy(true);
        setNote(undefined);
        void promise.then(
            (next) => {
                applyConfig(next, pick);
                setBusy(false);
                if (okNote !== undefined) setNote(okNote);
            },
            (error: unknown) => fail(error),
        );
    };

    const selectFlow = (flow: FlowDef): void => {
        setSelectedFlowId(flow.id);
        setCreating(false);
        setName(flow.name);
        setScope(flow.scope);
        setSteps(stepsOf(flow));
        setNote(undefined);
        setConfirmDelete(false);
    };

    const startCreateFlow = (): void => {
        setCreating(true);
        setSelectedFlowId(undefined);
        setName('');
        setScope(config?.scopes[0]?.id ?? 'dev');
        setSteps([{ id: 'step-1', title: '', hint: '' }]);
        setNote(undefined);
        setConfirmDelete(false);
    };

    const stepChanged = (index: number, patch: Partial<StepDraft>): void => {
        setSteps((current) => current.map((step, i) => (i === index ? { ...step, ...patch } : step)));
    };

    const moveStep = (index: number, delta: -1 | 1): void => {
        setSteps((current) => {
            const target = index + delta;
            if (target < 0 || target >= current.length) return current;
            const next = [...current];
            const [picked] = next.splice(index, 1);
            if (picked !== undefined) next.splice(target, 0, picked);
            return next;
        });
    };

    const saveFlowDraft = (): void => {
        const api = diy2.flows;
        if (api === undefined) return;
        const payloadSteps: FlowStepDef[] = steps
            .filter((step) => step.id.trim() !== '' || step.title.trim() !== '')
            .map((step) => ({
                id: step.id.trim(),
                title: step.title.trim(),
                ...(step.hint.trim() === '' ? {} : { hint: step.hint.trim() }),
            }));
        const input = {
            ...(creating || selectedFlowId === undefined ? {} : { id: selectedFlowId }),
            name,
            scope,
            steps: payloadSteps,
        };
        setBusy(true);
        setNote(undefined);
        void api.saveFlow(input).then(
            (back) => {
                const { flow: saved, ...rest } = back;
                setConfig(rest);
                applyFlowDraft(rest, saved.id);
                setCreating(false);
                setBusy(false);
                setNote(creating ? `已新建：${saved.name}` : `已保存：${saved.name}`);
            },
            (error: unknown) => fail(error),
        );
    };

    const removeFlowDraft = (): void => {
        const api = diy2.flows;
        if (api === undefined || selectedFlowId === undefined) return;
        if (!confirmDelete) {
            setConfirmDelete(true);
            return;
        }
        run(api.removeFlow(selectedFlowId), undefined, `已删除：${name}`);
        setNote(undefined);
    };

    const resetFlowDraft = (): void => {
        const api = diy2.flows;
        if (api === undefined || selectedFlowId === undefined) return;
        run(api.resetFlow(selectedFlowId), selectedFlowId, '已恢复默认');
    };

    const currentFlow = config?.flows.find((flow) => flow.id === selectedFlowId);
    const builtinFlow = creating ? false : currentFlow?.builtin === true;
    const flowEditable = creating || currentFlow !== undefined;

    // 领域化语义树（示范）：flow 模板 / 表单字段 / 步骤条目 / 动作。节点里的 target = 真实控件的 data-agent-id，
    // 执行仍由 agent 调 act_page 点击这些控件（与人类同一入口）；这里只是只读发现 + 当前值展示。
    const scopeName = config?.scopes.find((item) => item.id === scope)?.name ?? scope;
    const semantic: SemanticNode = {
        kind: 'region',
        id: 'flow-templates',
        domain: 'settings.flow',
        title: 'flow 模板配置',
        summary: `${String(config?.flows.length ?? 0)} 个 flow 模板 · ${String(config?.types.length ?? 0)} 个批次类型`,
        children: [
            {
                kind: 'list',
                id: 'flow.templates',
                title: 'flow 模板列表',
                summary: `${String(config?.flows.length ?? 0)} 个模板`,
                items: (config?.flows ?? []).map((flow) => ({
                    kind: 'item' as const,
                    id: `flow:${flow.id}`,
                    title: flow.name,
                    fields: [
                        { label: 'id', value: flow.id },
                        { label: 'scope', value: flow.scope },
                        ...(flow.builtin === true ? [{ label: '内置示范', value: '可改、不可删' }] : []),
                    ],
                    actions: [{ title: '选中查看', target: `flow.item.${flow.id}` }],
                })),
            },
            {
                kind: 'form',
                id: 'flow.details',
                title: creating ? '新建 flow 模板' : '当前 flow 模板信息',
                state: { editing: flowEditable, busy, creating },
                fields: [
                    { label: '名称', value: name, target: 'flow.name', editable: flowEditable && !busy },
                    { label: 'scope', value: scopeName, target: 'flow.scope', editable: flowEditable && !busy },
                    ...(selectedFlowId === undefined ? [] : [{ label: 'id', value: selectedFlowId }]),
                    ...(builtinFlow ? [{ label: '内置示范', value: '可改、不可删' }] : []),
                ],
                actions: [
                    { title: creating ? '保存（新建）' : '保存', target: 'flow.save', disabled: !flowEditable || busy },
                    ...(builtinFlow ? [{ title: '恢复默认', target: 'flow.reset', disabled: busy }] : []),
                    ...(!creating && currentFlow !== undefined && !builtinFlow
                        ? [
                              {
                                  title: confirmDelete ? '确认删除' : '删除',
                                  target: 'flow.remove',
                                  disabled: busy,
                                  hint: confirmDelete ? '再点一次确认删除' : '第一次点只是进入确认态',
                              },
                          ]
                        : []),
                ],
            },
            {
                kind: 'list',
                id: 'flow.steps',
                title: '步骤列表',
                summary: `${String(steps.length)} 步（按顺序走）`,
                actions: [{ title: '添加步骤', target: 'flow.step.add', disabled: !flowEditable || busy }],
                items: steps.map((step, index) => ({
                    kind: 'item' as const,
                    id: step.id.trim() === '' ? `step:${String(index)}` : step.id,
                    title: step.title.trim() === '' ? step.id || `步骤 ${String(index + 1)}` : step.title,
                    fields: [
                        {
                            label: 'id',
                            value: step.id,
                            target: `flow.step.${String(index)}.id`,
                            editable: flowEditable && !busy,
                        },
                        {
                            label: '标题',
                            value: step.title,
                            target: `flow.step.${String(index)}.title`,
                            editable: flowEditable && !busy,
                        },
                        {
                            label: '提示',
                            value: step.hint,
                            target: `flow.step.${String(index)}.hint`,
                            editable: flowEditable && !busy,
                        },
                    ],
                    actions: [
                        {
                            title: '上移',
                            target: `flow.step.${String(index)}.up`,
                            disabled: !flowEditable || busy || index === 0,
                        },
                        {
                            title: '下移',
                            target: `flow.step.${String(index)}.down`,
                            disabled: !flowEditable || busy || index === steps.length - 1,
                        },
                        { title: '删除', target: `flow.step.${String(index)}.remove`, disabled: !flowEditable || busy },
                    ],
                })),
            },
            {
                kind: 'list',
                id: 'batch.types',
                title: '批次类型',
                summary: `${String(config?.types.length ?? 0)} 个类型（绑定默认 flow）`,
                actions: [{ title: '新建类型', target: 'flow.type.new.create' }],
                items: (config?.types ?? []).map((type) => ({
                    kind: 'item' as const,
                    id: `type:${type.id}`,
                    title: type.name,
                    fields: [
                        { label: 'id', value: type.id },
                        { label: '默认 flow', value: type.flowId ?? '无' },
                        ...(type.builtin === true ? [{ label: '内置', value: '是' }] : []),
                    ],
                    actions: [
                        { title: '保存', target: `flow.type.${type.id}.save` },
                        ...(type.builtin === true ? [] : [{ title: '删除', target: `flow.type.${type.id}.remove` }]),
                    ],
                })),
            },
        ],
    };
    useSemanticView(semantic);

    return (
        <div className="h-full min-h-0 overflow-auto p-4">
            <div className="max-w-6xl space-y-3">
                <div>
                    <h2 className="text-sm font-semibold text-foreground">flow 模板</h2>
                    <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                        批次类型绑定一个 flow 模板；批的 flow 步骤由 bot 标
                        done，没走完挡住验收。改模板后已开批跟随最新模板 （批上只存打勾态）。
                    </p>
                </div>

                <div className="flex min-h-72 gap-3">
                    <Card className="w-64 shrink-0 space-y-1 overflow-auto p-2">
                        <div className="flex items-center justify-between px-1 pb-1">
                            <span className="text-xs font-medium text-muted-foreground">flow 模板</span>
                            <Button
                                size="xs"
                                variant="outline"
                                data-agent-id="flow.new"
                                disabled={!loaded || busy}
                                onClick={startCreateFlow}
                            >
                                新建模板
                            </Button>
                        </div>
                        {!loaded ? (
                            <p className="px-1 text-xs text-muted-foreground">加载中…</p>
                        ) : config === null || config.flows.length === 0 ? (
                            <p className="px-1 text-xs text-muted-foreground">还没有模板</p>
                        ) : (
                            (config?.scopes ?? []).map((scopeItem) => {
                                const flows = config.flows.filter((flow) => flow.scope === scopeItem.id);
                                if (flows.length === 0) return null;
                                return (
                                    <div key={scopeItem.id} className="space-y-0.5">
                                        <p className="px-1 pt-1 text-xs text-muted-foreground">{scopeItem.name}</p>
                                        {flows.map((flow) => {
                                            const active = !creating && flow.id === selectedFlowId;
                                            return (
                                                <button
                                                    key={flow.id}
                                                    type="button"
                                                    data-agent-id={`flow.item.${flow.id}`}
                                                    onClick={() => selectFlow(flow)}
                                                    className={`flex w-full items-center justify-between gap-1 rounded px-2 py-1 text-left text-xs ${
                                                        active
                                                            ? 'bg-primary/20 font-medium ring-1 ring-primary/40'
                                                            : 'hover:bg-muted/60'
                                                    }`}
                                                >
                                                    <span className="min-w-0 flex-1 truncate">{flow.name}</span>
                                                    {flow.builtin === true ? (
                                                        <Badge variant="secondary">示范</Badge>
                                                    ) : null}
                                                </button>
                                            );
                                        })}
                                    </div>
                                );
                            })
                        )}
                    </Card>

                    <Card className="min-w-0 flex-1 space-y-3 p-3">
                        {creating ? (
                            <p className="text-xs text-muted-foreground">新建 flow 模板</p>
                        ) : currentFlow === undefined ? (
                            <p className="text-xs text-muted-foreground">左侧选一个模板，或点「新建模板」。</p>
                        ) : null}

                        <div className="flex flex-wrap gap-2">
                            <div className="min-w-40 flex-1 space-y-1">
                                <label className="text-xs text-muted-foreground">模板名称</label>
                                <Input
                                    data-agent-id="flow.name"
                                    value={name}
                                    disabled={!flowEditable || busy}
                                    placeholder="比如：需求开发 / bug 修复"
                                    onChange={(event) => setName(event.target.value)}
                                />
                            </div>
                            <div className="w-36 space-y-1">
                                <label className="text-xs text-muted-foreground">scope</label>
                                <Select
                                    items={(config?.scopes ?? []).map((item) => ({ value: item.id, label: item.name }))}
                                    value={scope}
                                    onValueChange={(next) => setScope(String(next))}
                                >
                                    <SelectTrigger
                                        size="sm"
                                        className="w-full"
                                        data-agent-id="flow.scope"
                                        disabled={!flowEditable || busy}
                                    >
                                        <SelectValue />
                                    </SelectTrigger>
                                    <SelectContent>
                                        {(config?.scopes ?? []).map((item) => (
                                            <SelectItem key={item.id} value={item.id}>
                                                {item.name}
                                            </SelectItem>
                                        ))}
                                    </SelectContent>
                                </Select>
                            </div>
                        </div>

                        <div className="space-y-1">
                            <div className="flex items-center justify-between">
                                <span className="text-xs text-muted-foreground">
                                    步骤（按顺序走；id 用于批上的打勾态）
                                </span>
                                <Button
                                    size="xs"
                                    variant="outline"
                                    data-agent-id="flow.step.add"
                                    disabled={!flowEditable || busy}
                                    onClick={() =>
                                        setSteps((current) => {
                                            // 删过中间步骤后 length+1 可能与已有 id 撞车 → 往后找第一个没占用的
                                            const taken = new Set(current.map((step) => step.id.trim()));
                                            let n = current.length + 1;
                                            while (taken.has(`step-${String(n)}`)) n += 1;
                                            return [...current, { id: `step-${String(n)}`, title: '', hint: '' }];
                                        })
                                    }
                                >
                                    加一步
                                </Button>
                            </div>
                            <div className="space-y-1">
                                {steps.length === 0 ? (
                                    <p className="text-xs text-muted-foreground">还没有步骤（至少一步）。</p>
                                ) : (
                                    steps.map((step, index) => (
                                        <div key={index} className="flex items-center gap-1.5">
                                            <Input
                                                data-agent-id={`flow.step.${String(index)}.id`}
                                                value={step.id}
                                                disabled={!flowEditable || busy}
                                                placeholder="id（step-1）"
                                                className="w-28 font-mono text-xs"
                                                onChange={(event) => stepChanged(index, { id: event.target.value })}
                                            />
                                            <Input
                                                data-agent-id={`flow.step.${String(index)}.title`}
                                                value={step.title}
                                                disabled={!flowEditable || busy}
                                                placeholder="标题（开发 / review …）"
                                                className="w-36 text-xs"
                                                onChange={(event) => stepChanged(index, { title: event.target.value })}
                                            />
                                            <Input
                                                data-agent-id={`flow.step.${String(index)}.hint`}
                                                value={step.hint}
                                                disabled={!flowEditable || busy}
                                                placeholder="给 bot 的判定提示（可选）"
                                                className="min-w-0 flex-1 text-xs"
                                                onChange={(event) => stepChanged(index, { hint: event.target.value })}
                                            />
                                            <Button
                                                size="xs"
                                                variant="ghost"
                                                data-agent-id={`flow.step.${String(index)}.up`}
                                                disabled={!flowEditable || busy || index === 0}
                                                className="text-muted-foreground"
                                                onClick={() => moveStep(index, -1)}
                                            >
                                                ↑
                                            </Button>
                                            <Button
                                                size="xs"
                                                variant="ghost"
                                                data-agent-id={`flow.step.${String(index)}.down`}
                                                disabled={!flowEditable || busy || index === steps.length - 1}
                                                className="text-muted-foreground"
                                                onClick={() => moveStep(index, 1)}
                                            >
                                                ↓
                                            </Button>
                                            <Button
                                                size="xs"
                                                variant="ghost"
                                                data-agent-id={`flow.step.${String(index)}.remove`}
                                                disabled={!flowEditable || busy}
                                                className="text-muted-foreground"
                                                onClick={() =>
                                                    setSteps((current) => current.filter((_, i) => i !== index))
                                                }
                                            >
                                                删
                                            </Button>
                                        </div>
                                    ))
                                )}
                            </div>
                        </div>

                        <div className="flex items-center gap-1.5 border-t border-border pt-3">
                            <Button
                                size="xs"
                                data-agent-id="flow.save"
                                disabled={!flowEditable || busy}
                                onClick={saveFlowDraft}
                            >
                                保存
                            </Button>
                            {builtinFlow ? (
                                <Button
                                    size="xs"
                                    variant="outline"
                                    data-agent-id="flow.reset"
                                    disabled={busy}
                                    onClick={resetFlowDraft}
                                    className="text-muted-foreground"
                                >
                                    恢复默认
                                </Button>
                            ) : null}
                            {!creating && currentFlow !== undefined && !builtinFlow ? (
                                <Button
                                    size="xs"
                                    variant="outline"
                                    data-agent-id="flow.remove"
                                    disabled={busy}
                                    onClick={removeFlowDraft}
                                    className="text-muted-foreground"
                                >
                                    {confirmDelete ? '再点一次确认删除' : '删除'}
                                </Button>
                            ) : null}
                        </div>
                        {currentFlow !== undefined && (
                            <p className="text-xs text-muted-foreground">
                                id：<code className="font-mono">{currentFlow.id}</code>
                                {builtinFlow ? '（示范模板：可改、不可删）' : ''}
                            </p>
                        )}
                        {note === undefined ? null : <p className="text-xs text-muted-foreground">{note}</p>}
                    </Card>
                </div>

                <Card className="space-y-2 p-3">
                    <div className="flex items-center justify-between">
                        <span className="text-xs font-medium text-muted-foreground">批次类型（绑定默认 flow）</span>
                    </div>
                    {config !== null && (
                        <div className="space-y-2">
                            {config.types.map((type) => (
                                <TypeRow
                                    key={type.id}
                                    type={type}
                                    config={config}
                                    busy={busy}
                                    onDone={(next, noteText) => {
                                        applyConfig(next);
                                        setNote(noteText);
                                    }}
                                    onError={(error) => setNote(error instanceof Error ? error.message : String(error))}
                                    onBusy={setBusy}
                                />
                            ))}
                            <NewTypeRow
                                config={config}
                                onDone={(next, noteText) => {
                                    applyConfig(next);
                                    setNote(noteText);
                                }}
                                onError={(error) => setNote(error instanceof Error ? error.message : String(error))}
                            />
                        </div>
                    )}
                </Card>
            </div>
        </div>
    );
}

function TypeRow(props: {
    type: BatchTypeDef;
    config: FlowsConfig;
    busy: boolean;
    onDone: (next: FlowsConfig, note?: string) => void;
    onError: (error: unknown) => void;
    onBusy: (busy: boolean) => void;
}): React.JSX.Element {
    const { type, config, busy, onDone, onError, onBusy } = props;
    const [name, setName] = React.useState(type.name);
    const [flowId, setFlowId] = React.useState(type.flowId ?? NO_FLOW);
    const [confirmDelete, setConfirmDelete] = React.useState(false);
    React.useEffect(() => {
        setName(type.name);
        setFlowId(type.flowId ?? NO_FLOW);
        setConfirmDelete(false);
    }, [type.name, type.flowId]);
    const api = diy2.flows;
    const save = (): void => {
        if (api === undefined) return;
        onBusy(true);
        void api
            .saveType({ id: type.id, name, flowId: flowId === NO_FLOW ? null : flowId })
            .then((back) => {
                onBusy(false);
                const { type: _saved, ...next } = back;
                onDone(next, `已保存类型：${name}`);
            })
            .catch((error: unknown) => {
                onBusy(false);
                onError(error);
            });
    };
    const remove = (): void => {
        if (api === undefined) return;
        if (!confirmDelete) {
            setConfirmDelete(true);
            return;
        }
        onBusy(true);
        void api
            .removeType(type.id)
            .then((next) => {
                onBusy(false);
                onDone(next, `已删除类型：${type.name}`);
            })
            .catch((error: unknown) => {
                onBusy(false);
                onError(error);
            });
    };
    return (
        <div className="flex flex-wrap items-center gap-1.5">
            <Input
                data-agent-id={`flow.type.${type.id}.name`}
                value={name}
                disabled={busy}
                className="w-36 text-xs"
                onChange={(event) => setName(event.target.value)}
            />
            <Select
                items={[
                    { value: NO_FLOW, label: '无 flow（普通聊天）' },
                    ...config.flows.map((flow) => ({ value: flow.id, label: `${flow.name}（${flow.id}）` })),
                ]}
                value={flowId}
                onValueChange={(next) => setFlowId(String(next))}
            >
                <SelectTrigger size="sm" className="w-52" data-agent-id={`flow.type.${type.id}.flow`} disabled={busy}>
                    <SelectValue />
                </SelectTrigger>
                <SelectContent>
                    <SelectItem value={NO_FLOW}>无 flow（普通聊天）</SelectItem>
                    {config.flows.map((flow) => (
                        <SelectItem key={flow.id} value={flow.id}>
                            {`${flow.name}（${flow.id}）`}
                        </SelectItem>
                    ))}
                </SelectContent>
            </Select>
            <span className="font-mono text-xs text-muted-foreground">{type.id}</span>
            {type.builtin === true ? <Badge variant="secondary">内置</Badge> : null}
            <Button
                size="xs"
                variant="outline"
                data-agent-id={`flow.type.${type.id}.save`}
                disabled={busy}
                onClick={save}
            >
                保存
            </Button>
            {type.builtin === true ? null : (
                <Button
                    size="xs"
                    variant="ghost"
                    data-agent-id={`flow.type.${type.id}.remove`}
                    disabled={busy}
                    className="text-muted-foreground"
                    onClick={remove}
                >
                    {confirmDelete ? '再点一次确认删除' : '删除'}
                </Button>
            )}
        </div>
    );
}

function NewTypeRow(props: {
    config: FlowsConfig;
    onDone: (next: FlowsConfig, note?: string) => void;
    onError: (error: unknown) => void;
}): React.JSX.Element {
    const { config, onDone, onError } = props;
    const [name, setName] = React.useState('');
    const [flowId, setFlowId] = React.useState(NO_FLOW);
    const [busy, setBusy] = React.useState(false);
    const api = diy2.flows;
    const create = (): void => {
        if (api === undefined) return;
        if (name.trim() === '') {
            onError(new Error('要给类型名称'));
            return;
        }
        setBusy(true);
        void api
            .saveType({ name, flowId: flowId === NO_FLOW ? null : flowId })
            .then((back) => {
                setBusy(false);
                setName('');
                setFlowId(NO_FLOW);
                const { type: _saved, ...next } = back;
                onDone(next, `已新建类型：${name}`);
            })
            .catch((error: unknown) => {
                setBusy(false);
                onError(error);
            });
    };
    return (
        <div className="flex flex-wrap items-center gap-1.5 border-t border-border pt-2">
            <Input
                data-agent-id="flow.type.new.name"
                value={name}
                disabled={busy}
                placeholder="新类型名称（如 金融分析）"
                className="w-44 text-xs"
                onChange={(event) => setName(event.target.value)}
            />
            <Select
                items={[
                    { value: NO_FLOW, label: '无 flow' },
                    ...config.flows.map((flow) => ({ value: flow.id, label: flow.name })),
                ]}
                value={flowId}
                onValueChange={(next) => setFlowId(String(next))}
            >
                <SelectTrigger size="sm" className="w-44" data-agent-id="flow.type.new.flow" disabled={busy}>
                    <SelectValue />
                </SelectTrigger>
                <SelectContent>
                    <SelectItem value={NO_FLOW}>无 flow（普通聊天）</SelectItem>
                    {config.flows.map((flow) => (
                        <SelectItem key={flow.id} value={flow.id}>
                            {flow.name}
                        </SelectItem>
                    ))}
                </SelectContent>
            </Select>
            <Button size="xs" variant="outline" data-agent-id="flow.type.new.create" disabled={busy} onClick={create}>
                新建类型
            </Button>
        </div>
    );
}
