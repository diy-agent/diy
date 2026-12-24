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

interface StepDraft {
    id: string;
    title: string;
    hint: string;
}

function stepsOf(flow: FlowDef | undefined): StepDraft[] {
    return (flow?.steps ?? []).map((step) => ({ id: step.id, title: step.title, hint: step.hint ?? '' }));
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

    const pick = (next: FlowCatalog, want: string | undefined, create = false): void => {
        setCatalog(next);
        setCreating(create);
        const target = create ? undefined : next.flows.find((flow) => flow.id === want) ?? next.flows[0];
        setSelectedId(target?.id);
        setName(target?.name ?? '');
        setFormId(target?.formId ?? next.workForms[0]?.id ?? 'dev');
        setSteps(create ? [{ id: 'step-1', title: '', hint: '' }] : stepsOf(target));
        setNote(undefined);
    };

    React.useEffect(() => {
        let alive = true;
        const api = diy2.flows;
        if (api === undefined) return;
        void api.list().then(
            (next) => {
                if (alive) pick(next, undefined);
            },
            () => undefined,
        );
        return () => {
            alive = false;
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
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

    const forms = catalog?.workForms ?? [];
    const flows = catalog?.flows ?? [];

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
                                            value={renamingForm.name}
                                            onChange={(event) => setRenamingForm({ id: form.id, name: event.target.value })}
                                            className="h-7 w-40"
                                        />
                                        <Button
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
                                            size="xs"
                                            variant="ghost"
                                            onClick={() => setRenamingForm({ id: form.id, name: form.name })}
                                        >
                                            改名
                                        </Button>
                                        <Button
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
                                placeholder="新工作形式名称"
                                value={newFormName}
                                onChange={(event) => setNewFormName(event.target.value)}
                                className="h-7 w-40"
                            />
                            <Button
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
                                <Input value={name} onChange={(event) => setName(event.target.value)} className="h-7" />
                            </div>
                            <div className="flex min-w-0 items-center gap-2">
                                <span className="w-16 shrink-0 text-xs text-muted-foreground">工作形式</span>
                                <div className="flex min-w-0 flex-wrap gap-1">
                                    {forms.map((form) => (
                                        <Button
                                            key={form.id}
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
                                            placeholder="id（小写/数字/连字符）"
                                            value={step.id}
                                            onChange={(event) => setStep(index, { id: event.target.value })}
                                            className="h-7 w-24 shrink-0"
                                        />
                                        <Input
                                            placeholder="阶段名"
                                            value={step.title}
                                            onChange={(event) => setStep(index, { title: event.target.value })}
                                            className="h-7 w-32 shrink-0"
                                        />
                                        <Input
                                            placeholder="提示（给 bot 的判定，可选）"
                                            value={step.hint}
                                            onChange={(event) => setStep(index, { hint: event.target.value })}
                                            className="h-7 min-w-0 flex-1"
                                        />
                                        <Button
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
                                <Button size="xs" disabled={busy || name.trim() === ''} onClick={save}>
                                    {creating ? '新建' : '保存'}
                                </Button>
                                {!creating && selectedId !== undefined && (
                                    <>
                                        {flows.find((flow) => flow.id === selectedId)?.archived === true ? (
                                            <Button
                                                size="xs"
                                                variant="outline"
                                                disabled={busy}
                                                onClick={() => run(diy2.flows.unarchiveFlow(selectedId))}
                                            >
                                                取消归档
                                            </Button>
                                        ) : (
                                            <Button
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
