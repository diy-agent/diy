// FlowTemplatesView.tsx —— 「设置 → 工作形式与工作流」这一页（批 24 改版）。
//
// 两层（批 24 定稿 §2.1）：
//   · 工作形式（workForms：开发 / 金融…）：可增删改名；下有 flow（或被项目引用）时不能删；
//   · 工作流（flows：每个带 formId + steps）：可改、可归档（不删）、内置模板可恢复默认。
// 落盘 `<home>/flow/`（文件真源）：index.json + specs/<flowId>/flow.json，写方法走 `diy2.flows.*`。
import { diy2 } from '@diy-agent/entity-chat';
import type { FlowCatalog, FlowDef } from '@diy-agent/protocol';
import * as React from 'react';

import { Button, Card, Input } from '@diy-agent/ui-shadcn';
import { useSemanticView, type SemanticNode } from '@diy-agent/workbench-shell';

interface StepDraft {
    id: string;
    title: string;
    hint: string;
}

function stepsOf(flow: FlowDef | undefined): StepDraft[] {
    return (flow?.steps ?? []).map((step) => ({ id: step.id, title: step.title, hint: step.hint ?? '' }));
}

/**
 * 选完一个 flow 后各编辑字段该是什么（纯函数：mount 的 useEffect 也能直接用，
 * 不必闭包依赖组件里的 `pick` —— 之前用 eslint-disable 压 exhaustive-deps，
 * react-compiler 构建告警直接红；抽成纯函数后无依赖可漏）。
 */
function pickState(next: FlowCatalog, want: string | undefined, create: boolean): {
    creating: boolean;
    selectedId: string | undefined;
    name: string;
    formId: string;
    steps: StepDraft[];
} {
    const target = create ? undefined : next.flows.find((flow) => flow.id === want) ?? next.flows[0];
    return {
        creating: create,
        selectedId: target?.id,
        name: target?.name ?? '',
        formId: target?.formId ?? next.workForms[0]?.id ?? 'dev',
        steps: create ? [{ id: 'step-1', title: '', hint: '' }] : stepsOf(target),
    };
}

export function FlowTemplatesView(): React.JSX.Element {
    const [catalog, setCatalog] = React.useState<FlowCatalog | null>(null);
    const [selectedId, setSelectedId] = React.useState<string | undefined>(undefined);
    const [creating, setCreating] = React.useState(false);
    const [name, setName] = React.useState('');
    const [formId, setFormId] = React.useState('dev');
    const [steps, setSteps] = React.useState<StepDraft[]>([]);
    const [note, setNote] = React.useState<string | undefined>(undefined);
    const [busy, setBusy] = React.useState(false);
    const [newFormName, setNewFormName] = React.useState('');
    const [renamingForm, setRenamingForm] = React.useState<{ id: string; name: string } | null>(null);

    const applyPick = (next: FlowCatalog, picked: ReturnType<typeof pickState>): void => {
        setCatalog(next);
        setCreating(picked.creating);
        setSelectedId(picked.selectedId);
        setName(picked.name);
        setFormId(picked.formId);
        setSteps(picked.steps);
        setNote(undefined);
    };

    const pick = (next: FlowCatalog, want: string | undefined, create = false): void => {
        applyPick(next, pickState(next, want, create));
    };

    React.useEffect(() => {
        let alive = true;
        const api = diy2.flows;
        if (api === undefined) return;
        void api.list().then(
            (next) => {
                if (!alive) return;
                const picked = pickState(next, undefined, false);
                setCatalog(next);
                setCreating(picked.creating);
                setSelectedId(picked.selectedId);
                setName(picked.name);
                setFormId(picked.formId);
                setSteps(picked.steps);
                setNote(undefined);
            },
            () => undefined,
        );
        return () => {
            alive = false;
        };
    }, []);

    const run = (promise: Promise<FlowCatalog>, pickId?: string, create = false, ok?: string): void => {
        setBusy(true);
        setNote(undefined);
        void promise.then(
            (next) => {
                setBusy(false);
                pick(next, pickId ?? selectedId, create);
                if (ok !== undefined) setNote(ok);
            },
            (error: unknown) => {
                setBusy(false);
                setNote(error instanceof Error ? error.message : String(error));
            },
        );
    };

    const selectFlow = (flow: FlowDef): void => {
        setSelectedId(flow.id);
        setCreating(false);
        setName(flow.name);
        setFormId(flow.formId);
        setSteps(stepsOf(flow));
        setNote(undefined);
    };

    const save = (): void => {
        if (busy) return;
        const payload = {
            ...(creating ? {} : { id: selectedId }),
            name,
            formId,
            steps: steps
                .filter((step) => step.id.trim() !== '' && step.title.trim() !== '')
                .map((step) => ({
                    id: step.id.trim(),
                    title: step.title.trim(),
                    ...(step.hint.trim() === '' ? {} : { hint: step.hint.trim() }),
                })),
        };
        if (creating) {
            setBusy(true);
            setNote(undefined);
            void diy2.flows.saveFlow(payload).then(
                (next) => {
                    setBusy(false);
                    pick(next, next.flow.id);
                    setNote('已新建工作流');
                },
                (error: unknown) => {
                    setBusy(false);
                    setNote(error instanceof Error ? error.message : String(error));
                },
            );
            return;
        }
        run(diy2.flows.saveFlow(payload), selectedId, false, '已保存（阶段结构变了 → 在办批转待评估）');
    };

    const setStep = (index: number, patch: Partial<StepDraft>): void => {
        setSteps((list) => list.map((step, i) => (i === index ? { ...step, ...patch } : step)));
    };

    /** 步骤上移 / 下移（-1 / +1）：顺序就是推进顺序（批 24 恢复 main 里被删掉的排序按钮） */
    const moveStep = (index: number, delta: -1 | 1): void => {
        setSteps((list) => {
            const target = index + delta;
            if (target < 0 || target >= list.length) return list;
            const next = [...list];
            [next[index], next[target]] = [next[target]!, next[index]!];
            return next;
        });
    };

    const forms = catalog?.workForms ?? [];
    const flows = catalog?.flows ?? [];
    const currentFlow = creating ? undefined : flows.find((flow) => flow.id === selectedId);

    // 领域语义树（页面助手/agent 靠它认控件；target = 控件的 data-agent-id）
    const semantic: SemanticNode = {
        kind: 'region',
        id: 'flow-templates',
        domain: 'settings.flow',
        title: '工作形式与工作流配置',
        summary: `${String(forms.length)} 个工作形式 · ${String(flows.length)} 条工作流`,
        children: [
            {
                kind: 'list',
                id: 'flow.workforms',
                title: '工作形式列表',
                summary: `${String(forms.length)} 个工作形式`,
                actions: [{ title: '新增工作形式', target: 'flow.form.create', disabled: busy }],
                items: forms.map((form) => ({
                    kind: 'item' as const,
                    id: `form:${form.id}`,
                    title: form.name,
                    fields: [
                        { label: 'id', value: form.id },
                        { label: '工作流数', value: String(flows.filter((flow) => flow.formId === form.id).length) },
                    ],
                    actions: [
                        { title: '改名', target: `flow.form.${form.id}.rename`, disabled: busy },
                        { title: '删除', target: `flow.form.${form.id}.remove`, disabled: busy },
                    ],
                })),
            },
            {
                kind: 'list',
                id: 'flow.flows',
                title: '工作流列表',
                summary: `${String(flows.length)} 条工作流`,
                actions: [{ title: '新建工作流', target: 'flow.new.create', disabled: busy }],
                items: flows.map((flow) => ({
                    kind: 'item' as const,
                    id: `flow:${flow.id}`,
                    title: flow.name,
                    fields: [
                        { label: 'id', value: flow.id },
                        { label: '工作形式', value: forms.find((form) => form.id === flow.formId)?.name ?? flow.formId },
                        ...(flow.builtin === true ? [{ label: '内置示范', value: '可改、不可删' }] : []),
                        ...(flow.archived === true ? [{ label: '状态', value: '已归档' }] : []),
                    ],
                    actions: [{ title: '选中查看', target: `flow.item.${flow.id}` }],
                })),
            },
            {
                kind: 'form',
                id: 'flow.details',
                title: creating ? '新建工作流' : '当前工作流',
                state: { editing: true, busy, creating },
                fields: [
                    { label: '名称', value: name, target: 'flow.name', editable: !busy },
                    {
                        label: '工作形式',
                        value: forms.find((form) => form.id === formId)?.name ?? formId,
                        target: `flow.form.${formId}`,
                        editable: !busy,
                    },
                    ...(selectedId === undefined ? [] : [{ label: 'id', value: selectedId }]),
                ],
                actions: [
                    { title: creating ? '新建' : '保存', target: 'flow.save', disabled: busy || name.trim() === '' },
                    ...(currentFlow === undefined
                        ? []
                        : [
                              currentFlow.archived === true
                                  ? { title: '取消归档', target: 'flow.unarchive', disabled: busy }
                                  : { title: '归档', target: 'flow.archive', disabled: busy },
                          ]),
                    ...(currentFlow?.builtin === true
                        ? [{ title: '恢复默认', target: 'flow.reset', disabled: busy }]
                        : []),
                ],
            },
            {
                kind: 'list',
                id: 'flow.steps',
                title: '阶段列表',
                summary: `${String(steps.length)} 步（按顺序走）`,
                actions: [{ title: '添加步骤', target: 'flow.step.add', disabled: busy }],
                items: steps.map((step, index) => ({
                    kind: 'item' as const,
                    id: step.id.trim() === '' ? `step:${String(index)}` : step.id,
                    title: step.title.trim() === '' ? step.id || `步骤 ${String(index + 1)}` : step.title,
                    fields: [
                        { label: 'id', value: step.id, target: `flow.step.${String(index)}.id`, editable: !busy },
                        { label: '阶段名', value: step.title, target: `flow.step.${String(index)}.title`, editable: !busy },
                        { label: '提示', value: step.hint, target: `flow.step.${String(index)}.hint`, editable: !busy },
                    ],
                    actions: [
                        { title: '上移', target: `flow.step.${String(index)}.up`, disabled: busy || index === 0 },
                        {
                            title: '下移',
                            target: `flow.step.${String(index)}.down`,
                            disabled: busy || index === steps.length - 1,
                        },
                        { title: '删除', target: `flow.step.${String(index)}.remove`, disabled: busy },
                    ],
                })),
            },
        ],
    };
    useSemanticView(semantic);

    return (
        <div className="flex min-w-0 flex-col gap-3 text-sm">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
                <h2 className="text-base font-medium">工作形式与工作流</h2>
                <span className="text-xs text-muted-foreground">
                    工作形式（开发 / 金融…）→ 工作流（阶段模板）；项目选形式，任务启用工作时选流
                </span>
            </div>
            {catalog === null ? (
                <div className="text-xs text-muted-foreground">读取中…</div>
            ) : (
                <>
                    <Card className="flex min-w-0 flex-col gap-2 p-3">
                        <div className="text-xs font-medium text-muted-foreground">工作形式</div>
                        {forms.map((form) => (
                            <div key={form.id} className="flex min-w-0 flex-wrap items-center gap-2 text-xs">
                                {renamingForm?.id === form.id ? (
                                    <>
                                        <Input
                                            data-agent-id={`flow.form.${form.id}.name`}
                                            value={renamingForm.name}
                                            onChange={(event) => setRenamingForm({ id: form.id, name: event.target.value })}
                                            className="h-7 w-40"
                                        />
                                        <Button
                                            data-agent-id={`flow.form.${form.id}.save`}
                                            size="xs"
                                            disabled={busy}
                                            onClick={() =>
                                                run(diy2.flows.saveWorkForm({ id: form.id, name: renamingForm.name }))
                                            }
                                        >
                                            保存
                                        </Button>
                                        <Button size="xs" variant="ghost" onClick={() => setRenamingForm(null)}>
                                            取消
                                        </Button>
                                    </>
                                ) : (
                                    <>
                                        <span className="font-medium">{form.name}</span>
                                        <span className="text-muted-foreground">{form.id}</span>
                                        <span className="text-muted-foreground">
                                            {flows.filter((flow) => flow.formId === form.id).length} 条流
                                        </span>
                                        <Button
                                            data-agent-id={`flow.form.${form.id}.rename`}
                                            size="xs"
                                            variant="ghost"
                                            onClick={() => setRenamingForm({ id: form.id, name: form.name })}
                                        >
                                            改名
                                        </Button>
                                        <Button
                                            data-agent-id={`flow.form.${form.id}.remove`}
                                            size="xs"
                                            variant="ghost"
                                            className="text-muted-foreground"
                                            disabled={busy}
                                            onClick={() => run(diy2.flows.removeWorkForm(form.id))}
                                        >
                                            删除
                                        </Button>
                                    </>
                                )}
                            </div>
                        ))}
                        <div className="flex min-w-0 items-center gap-2">
                            <Input
                                data-agent-id="flow.form.create.name"
                                placeholder="新工作形式名称"
                                value={newFormName}
                                onChange={(event) => setNewFormName(event.target.value)}
                                className="h-7 w-40"
                            />
                            <Button
                                data-agent-id="flow.form.create"
                                size="xs"
                                disabled={busy || newFormName.trim() === ''}
                                onClick={() => {
                                    const text = newFormName.trim();
                                    setNewFormName('');
                                    run(diy2.flows.saveWorkForm({ name: text }));
                                }}
                            >
                                新增形式
                            </Button>
                        </div>
                    </Card>

                    <div className="flex min-w-0 flex-wrap items-start gap-3">
                        <Card className="flex min-w-0 flex-col gap-1 p-2">
                            <Button
                                data-agent-id="flow.new.create"
                                size="xs"
                                variant="outline"
                                disabled={busy}
                                onClick={() => {
                                    setCreating(true);
                                    setSelectedId(undefined);
                                    setName('');
                                    setFormId(forms[0]?.id ?? 'dev');
                                    setSteps([{ id: 'step-1', title: '', hint: '' }]);
                                    setNote(undefined);
                                }}
                            >
                                ＋ 新建工作流
                            </Button>
                            {flows.map((flow) => (
                                <button
                                    key={flow.id}
                                    type="button"
                                    data-agent-id={`flow.item.${flow.id}`}
                                    onClick={() => selectFlow(flow)}
                                    className={`flex min-w-0 items-center gap-1 rounded-md px-2 py-1 text-left text-xs ${
                                        flow.id === selectedId && !creating ? 'bg-muted font-medium' : ''
                                    }`}
                                >
                                    <span className="truncate">{flow.name}</span>
                                    {flow.archived === true && <span className="text-muted-foreground">（已归档）</span>}
                                    <span className="ml-auto shrink-0 text-muted-foreground">
                                        {forms.find((form) => form.id === flow.formId)?.name ?? flow.formId}
                                    </span>
                                </button>
                            ))}
                        </Card>

                        <Card className="flex min-w-0 flex-1 flex-col gap-2 p-3">
                            <div className="flex min-w-0 items-center gap-2">
                                <span className="w-16 shrink-0 text-xs text-muted-foreground">名称</span>
                                <Input
                                    data-agent-id="flow.name"
                                    value={name}
                                    onChange={(event) => setName(event.target.value)}
                                    className="h-7"
                                />
                            </div>
                            <div className="flex min-w-0 items-center gap-2">
                                <span className="w-16 shrink-0 text-xs text-muted-foreground">工作形式</span>
                                <div className="flex min-w-0 flex-wrap gap-1">
                                    {forms.map((form) => (
                                        <Button
                                            key={form.id}
                                            data-agent-id={`flow.form.${form.id}`}
                                            size="xs"
                                            variant={formId === form.id ? 'default' : 'outline'}
                                            onClick={() => setFormId(form.id)}
                                        >
                                            {form.name}
                                        </Button>
                                    ))}
                                </div>
                            </div>
                            <div className="flex min-w-0 flex-col gap-1">
                                <div className="flex items-center justify-between">
                                    <span className="text-xs text-muted-foreground">阶段（顺序 = 推进顺序）</span>
                                    <Button
                                        data-agent-id="flow.step.add"
                                        size="xs"
                                        variant="ghost"
                                        onClick={() => setSteps((list) => [...list, { id: '', title: '', hint: '' }])}
                                    >
                                        ＋ 加一步
                                    </Button>
                                </div>
                                {steps.map((step, index) => (
                                    <div key={index} className="flex min-w-0 items-center gap-1">
                                        <span className="w-4 shrink-0 text-right text-xs text-muted-foreground">
                                            {index + 1}
                                        </span>
                                        <Input
                                            data-agent-id={`flow.step.${String(index)}.id`}
                                            placeholder="id（小写/数字/连字符）"
                                            value={step.id}
                                            onChange={(event) => setStep(index, { id: event.target.value })}
                                            className="h-7 w-24 shrink-0"
                                        />
                                        <Input
                                            data-agent-id={`flow.step.${String(index)}.title`}
                                            placeholder="阶段名"
                                            value={step.title}
                                            onChange={(event) => setStep(index, { title: event.target.value })}
                                            className="h-7 w-32 shrink-0"
                                        />
                                        <Input
                                            data-agent-id={`flow.step.${String(index)}.hint`}
                                            placeholder="提示（给 bot 的判定，可选）"
                                            value={step.hint}
                                            onChange={(event) => setStep(index, { hint: event.target.value })}
                                            className="h-7 min-w-0 flex-1"
                                        />
                                        <Button
                                            data-agent-id={`flow.step.${String(index)}.up`}
                                            size="xs"
                                            variant="ghost"
                                            className="text-muted-foreground"
                                            disabled={busy || index === 0}
                                            title="上移（提前一步）"
                                            onClick={() => moveStep(index, -1)}
                                        >
                                            ↑
                                        </Button>
                                        <Button
                                            data-agent-id={`flow.step.${String(index)}.down`}
                                            size="xs"
                                            variant="ghost"
                                            className="text-muted-foreground"
                                            disabled={busy || index === steps.length - 1}
                                            title="下移（挪后一步）"
                                            onClick={() => moveStep(index, 1)}
                                        >
                                            ↓
                                        </Button>
                                        <Button
                                            data-agent-id={`flow.step.${String(index)}.remove`}
                                            size="xs"
                                            variant="ghost"
                                            className="text-muted-foreground"
                                            onClick={() => setSteps((list) => list.filter((_, i) => i !== index))}
                                        >
                                            删
                                        </Button>
                                    </div>
                                ))}
                            </div>
                            <div className="flex min-w-0 flex-wrap items-center gap-2">
                                <Button data-agent-id="flow.save" size="xs" disabled={busy || name.trim() === ''} onClick={save}>
                                    {creating ? '新建' : '保存'}
                                </Button>
                                {!creating && selectedId !== undefined && (
                                    <>
                                        {flows.find((flow) => flow.id === selectedId)?.archived === true ? (
                                            <Button
                                                data-agent-id="flow.unarchive"
                                                size="xs"
                                                variant="outline"
                                                disabled={busy}
                                                onClick={() => run(diy2.flows.unarchiveFlow(selectedId))}
                                            >
                                                取消归档
                                            </Button>
                                        ) : (
                                            <Button
                                                data-agent-id="flow.archive"
                                                size="xs"
                                                variant="outline"
                                                disabled={busy}
                                                onClick={() => run(diy2.flows.archiveFlow(selectedId))}
                                            >
                                                归档
                                            </Button>
                                        )}
                                        {flows.find((flow) => flow.id === selectedId)?.builtin === true && (
                                            <Button
                                                data-agent-id="flow.reset"
                                                size="xs"
                                                variant="ghost"
                                                disabled={busy}
                                                onClick={() => run(diy2.flows.resetFlow(selectedId))}
                                            >
                                                恢复默认
                                            </Button>
                                        )}
                                    </>
                                )}
                                {note !== undefined && (
                                    <span className="text-xs text-muted-foreground">{note}</span>
                                )}
                            </div>
                        </Card>
                    </div>
                </>
            )}
        </div>
    );
}
