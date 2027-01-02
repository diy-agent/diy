// FlowTemplatesView.tsx —— 「设置 → 工作流与规范」整页（批 24 v3 专业化改版）。
//
// 模型（定稿 v3）：
//   · 工作流（flow）：独立共享的阶段模板（名称 + 有序步骤，每步有阶段名和给 agent 的指令）；
//   · 工作规范（spec）：一个工作流集合 + 预留扩展字段；内置默认规范 `default`（系统默认）；
//   · 项目选一个工作规范（默认演示规范）；
//   · 全局审批挡默认：自动挡（agent 自行决定阶段推进 / 验收）/ 人参与。
//
// 左侧树形目录（2026-12-24 用户裁）：
//   · 工作流 —— 每条工作流 + 「新建工作流」→ 右侧阶段卡片编辑器；
//   · 工作规范 —— 每个规范 + 「新建工作规范」→ 右侧规范编辑（名称 + 包含流）；
//   · 项目 —— 「项目的工作规范」单独页：表格列全部项目 × 其规范（一眼看全，不用点进某个规范）；
//   · 全局 —— 「全局默认审批挡」独立一页（全局一个配置，不属于某个规范）。
// 顶部「可视化 / 源码」：源码 = `<home>/flow/` 实际落盘文件原文。
import {
    diy,
    draftValueOf,
    formField,
    pageOwner,
    useChats,
    useDraftValue,
    CodePane,
} from '@diy-agent/entity-chat';
import { specOfProject, type FlowCatalog, type FlowDef, type FlowSettings } from '@diy-agent/protocol';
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
    Table,
    TableBody,
    TableCell,
    TableHead,
    TableHeader,
    TableRow,
    Textarea,
} from '@diy-agent/ui-shadcn';
import { useSemanticView, type SemanticNode } from '@diy-agent/workbench-shell';

interface StepDraft {
    id: string;
    title: string;
    hint: string;
}

function stepsOf(flow: FlowDef | undefined): StepDraft[] {
    return (flow?.steps ?? []).map((step) => ({ id: step.id, title: step.title, hint: step.hint ?? '' }));
}

const fmtError = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));

/** 工作流设置页的草稿 owner（page:<route>）；一条 flow / 一个 spec 各占一个 `form:<id>` 槽 */
const FLOWS_OWNER = pageOwner('flows');
interface FlowDraft {
    name: string;
    /** 总描述（可空；空串 = 清掉） */
    desc?: string;
    steps: StepDraft[];
}
interface SpecDraft {
    name: string;
    flows: string[];
}
const flowFieldOf = (id: string | undefined): string => formField(`flow:${id ?? 'new'}`);
const specFieldOf = (id: string | undefined): string => formField(`spec:${id ?? 'new'}`);

export function FlowTemplatesView(): React.JSX.Element {
    const chats = useChats();
    const projects = chats.filter((chat) => chat.type === 'project');

    const [pane, setPane] = React.useState<'flow' | 'spec' | 'projects' | 'settings'>('flow');
    const [creatingSpec, setCreatingSpec] = React.useState(false);
    const [catalog, setCatalog] = React.useState<FlowCatalog | null>(null);
    const [settings, setSettings] = React.useState<FlowSettings | null>(null);
    const [specId, setSpecId] = React.useState<string | undefined>(undefined);
    const [specName, setSpecName] = React.useState('');
    const [specFlows, setSpecFlows] = React.useState<string[]>([]);
    const [newSpecName, setNewSpecName] = React.useState('');
    const [flowId, setFlowId] = React.useState<string | undefined>(undefined);
    const [creatingFlow, setCreatingFlow] = React.useState(false);
    const [flowName, setFlowName] = React.useState('');
    const [flowDesc, setFlowDesc] = React.useState('');
    const [steps, setSteps] = React.useState<StepDraft[]>([]);
    const [note, setNote] = React.useState<{ text: string; error?: boolean } | null>(null);
    const [busy, setBusy] = React.useState(false);
    const [view, setView] = React.useState<'visual' | 'source'>('visual');
    const [source, setSource] = React.useState<Array<{ path: string; content: string }> | null>(null);
    const [sourcePath, setSourcePath] = React.useState<string | undefined>(undefined);
    const [dragFrom, setDragFrom] = React.useState<number | null>(null);
    const [dragOver, setDragOver] = React.useState<number | null>(null);

    // 草稿（每个 flow / spec 一条；新建用 `new` 槽）：写到一半刷新 / 误关还在，保存成功才清
    const flowDraft = useDraftValue<FlowDraft>(FLOWS_OWNER, flowFieldOf(creatingFlow ? undefined : flowId));
    const specDraft = useDraftValue<SpecDraft>(FLOWS_OWNER, specFieldOf(specId));
    const newSpecDraft = useDraftValue<{ name: string }>(FLOWS_OWNER, formField('spec-new'));

    /** 当前 flow / spec 的草稿是否已经盖到编辑态上（首次加载完草稿后补水） */
    const flowAppliedFor = React.useRef<string | undefined>(undefined);
    const specAppliedFor = React.useRef<string | undefined>(undefined);

    const pickFlow = (next: FlowCatalog, id: string | undefined): void => {
        setPane('flow');
        setCreatingFlow(false);
        const flow = next.flows.find((item) => item.id === id) ?? next.flows[0];
        setFlowId(flow?.id);
        // 该 flow 有未保存的草稿 → 恢复草稿；否则用服务端的（草稿还没拉回来时交给 effect 补水）
        const ready = flowDraft.loaded;
        const saved = ready ? (draftValueOf(FLOWS_OWNER, flowFieldOf(flow?.id)) as FlowDraft | undefined) : undefined;
        flowAppliedFor.current = ready ? flow?.id : undefined;
        if (saved !== undefined && Array.isArray(saved.steps)) {
            setFlowName(saved.name);
            setFlowDesc(typeof saved.desc === 'string' ? saved.desc : '');
            setSteps(saved.steps);
        } else {
            setFlowName(flow?.name ?? '');
            setFlowDesc(flow?.desc ?? '');
            setSteps(stepsOf(flow));
        }
        setNote(null);
    };

    const pickSpec = (next: FlowCatalog, id: string | undefined): void => {
        setPane('spec');
        setCreatingSpec(false);
        const spec = next.specs.find((item) => item.id === id) ?? next.specs[0];
        setSpecId(spec?.id);
        const ready = specDraft.loaded;
        const saved = ready ? (draftValueOf(FLOWS_OWNER, specFieldOf(spec?.id)) as SpecDraft | undefined) : undefined;
        specAppliedFor.current = ready ? spec?.id : undefined;
        if (saved !== undefined && Array.isArray(saved.flows)) {
            setSpecName(saved.name);
            setSpecFlows([...saved.flows]);
        } else {
            setSpecName(spec?.name ?? '');
            setSpecFlows([...(spec?.flows ?? [])]);
        }
    };

    React.useEffect(() => {
        let alive = true;
        void Promise.all([diy.flows.list(), diy.flows.settings()]).then(
            ([nextCatalog, nextSettings]) => {
                if (!alive) return;
                setCatalog(nextCatalog);
                setSettings(nextSettings);
                const spec = nextCatalog.specs[0];
                setSpecId(spec?.id);
                setSpecName(spec?.name ?? '');
                setSpecFlows([...(spec?.flows ?? [])]);
                const flow = nextCatalog.flows[0];
                setFlowId(flow?.id);
                setFlowName(flow?.name ?? '');
                setFlowDesc(flow?.desc ?? '');
                setSteps(stepsOf(flow));
            },
            () => undefined,
        );
        return () => {
            alive = false;
        };
    }, []);

    // 草稿首次加载完（或切换到另一条 flow / spec）→ 把草稿盖到编辑态上（没有草稿就不动）
    React.useEffect(() => {
        if (!flowDraft.loaded || creatingFlow) return;
        const key = flowId;
        if (key === undefined || flowAppliedFor.current === key) return;
        flowAppliedFor.current = key;
        const saved = flowDraft.value;
        if (saved !== undefined && Array.isArray(saved.steps)) {
            setFlowName(saved.name);
            if (typeof saved.desc === 'string') setFlowDesc(saved.desc);
            setSteps(saved.steps);
        }
    }, [flowDraft.loaded, flowDraft.value, flowId, creatingFlow]);

    React.useEffect(() => {
        if (!specDraft.loaded || creatingSpec) return;
        const key = specId;
        if (key === undefined || specAppliedFor.current === key) return;
        specAppliedFor.current = key;
        const saved = specDraft.value;
        if (saved !== undefined && Array.isArray(saved.flows)) {
            setSpecName(saved.name);
            setSpecFlows([...saved.flows]);
        }
    }, [specDraft.loaded, specDraft.value, specId, creatingSpec]);

    const reloadSource = React.useCallback((): void => {
        void diy.flows.source().then(
            (body) => {
                setSource(body.files);
                setSourcePath((prev) => prev ?? body.files[0]?.path);
            },
            (cause: unknown) => setNote({ text: fmtError(cause), error: true }),
        );
    }, []);

    React.useEffect(() => {
        if (view === 'source') reloadSource();
    }, [view, reloadSource]);

    const run = (promise: Promise<FlowCatalog>, ok: string, after?: (next: FlowCatalog) => void): void => {
        setBusy(true);
        setNote(null);
        void promise.then(
            (next) => {
                setBusy(false);
                setCatalog(next);
                if (after !== undefined) after(next);
                setNote({ text: ok });
                if (view === 'source') reloadSource();
            },
            (cause: unknown) => {
                setBusy(false);
                setNote({ text: fmtError(cause), error: true });
            },
        );
    };

    const saveSpec = (): void => {
        if (busy || specId === undefined) return;
        const name = specName.trim();
        if (name === '' || specFlows.length === 0) {
            setNote({ text: '规范要填名称，且至少包含一条工作流', error: true });
            return;
        }
        run(diy.flows.saveSpec({ id: specId, name, flows: specFlows }), '已保存工作规范', (next) => {
            specDraft.clear();
            const spec = next.specs.find((item) => item.id === specId);
            setSpecName(spec?.name ?? name);
            setSpecFlows([...(spec?.flows ?? specFlows)]);
        });
    };

    const createSpec = (): void => {
        const name = newSpecName.trim();
        if (busy || name === '') return;
        const flows = catalog?.flows.filter((flow) => flow.archived !== true).slice(0, 1).map((flow) => flow.id) ?? [];
        if (flows.length === 0) {
            setNote({ text: '先有一条工作流才能建规范', error: true });
            return;
        }
        setNewSpecName('');
        newSpecDraft.clear();
        run(diy.flows.saveSpec({ name, flows }), '已新建工作规范', (next) => {
            const created = next.specs.find((spec) => spec.name === name);
            if (created !== undefined) {
                setPane('spec');
                setCreatingSpec(false);
                setSpecId(created.id);
                specAppliedFor.current = created.id;
                setSpecName(created.name);
                setSpecFlows([...created.flows]);
            }
        });
    };

    const removeSpec = (): void => {
        if (busy || specId === undefined) return;
        specDraft.clear();
        run(diy.flows.removeSpec(specId), '已删除工作规范', (next) => pickSpec(next, undefined));
    };

    const toggleSpecFlow = (id: string): void => {
        const next = specFlows.includes(id) ? specFlows.filter((item) => item !== id) : [...specFlows, id];
        setSpecFlows(next);
        specDraft.setValue({ name: specName, flows: next });
    };

    const saveFlow = (): void => {
        if (busy) return;
        const payload = {
            ...(creatingFlow || flowId === undefined ? {} : { id: flowId }),
            name: flowName,
            // 总描述：空串 = 清掉，不给 = 沿用（这里总是显式传：编辑框清空即清掉）
            desc: flowDesc.trim(),
            steps: steps
                .filter((step) => step.id.trim() !== '' && step.title.trim() !== '')
                .map((step) => ({
                    id: step.id.trim(),
                    title: step.title.trim(),
                    ...(step.hint.trim() === '' ? {} : { hint: step.hint.trim() }),
                })),
        };
        if (payload.steps.length === 0) {
            setNote({ text: '工作流至少要有 1 个阶段（阶段要填 id 和标题）', error: true });
            return;
        }
        run(
            diy.flows.saveFlow(payload),
            creatingFlow ? '已新建工作流' : '已保存工作流',
            (next) => {
                flowDraft.clear();
                const saved = next.flows.find((flow) => flow.name === flowName.trim()) ?? next.flows.find((flow) => flow.id === flowId);
                if (saved !== undefined) {
                    setCreatingFlow(false);
                    setFlowId(saved.id);
                    flowAppliedFor.current = saved.id;
                    setFlowName(saved.name);
                    setFlowDesc(saved.desc ?? '');
                    setSteps(stepsOf(saved));
                }
            },
        );
    };

    const archiveFlow = (archived: boolean): void => {
        if (busy || flowId === undefined) return;
        run(diy.flows[archived ? 'archiveFlow' : 'unarchiveFlow'](flowId), archived ? '已归档工作流' : '已取消归档', (next) => {
            flowDraft.clear();
            const flow = next.flows.find((item) => item.id === flowId);
            if (flow !== undefined) {
                setFlowDesc(flow.desc ?? '');
                setSteps(stepsOf(flow));
            }
        });
    };

    const resetFlow = (): void => {
        if (busy || flowId === undefined) return;
        run(diy.flows.resetFlow(flowId), '已恢复默认模板', (next) => {
            flowDraft.clear();
            const flow = next.flows.find((item) => item.id === flowId);
            if (flow !== undefined) {
                setFlowName(flow.name);
                setFlowDesc(flow.desc ?? '');
                setSteps(stepsOf(flow));
            }
        });
    };

    const resetSpec = (): void => {
        if (busy || specId === undefined) return;
        run(diy.flows.resetSpec(specId), '已恢复默认规范', (next) => pickSpec(next, specId));
    };

    const saveApprovalMode = (mode: 'auto' | 'human'): void => {
        if (busy || settings?.approvalMode === mode) return;
        setBusy(true);
        setNote(null);
        void diy.flows.saveSettings({ approvalMode: mode }).then(
            (next) => {
                setBusy(false);
                setSettings(next);
                setNote({ text: `全局默认审批挡：${mode === 'auto' ? '自动挡' : '人参与'}` });
            },
            (cause: unknown) => {
                setBusy(false);
                setNote({ text: fmtError(cause), error: true });
            },
        );
    };

    const assignProjectSpec = (projectId: string, workSpecId: string): void => {
        setBusy(true);
        setNote(null);
        void diy.projects
            .update({ id: projectId, workSpecId })
            .then(
                () => diy.flows.list().then((next) => setCatalog(next)),
                (cause: unknown) => setNote({ text: fmtError(cause), error: true }),
            )
            .finally(() => setBusy(false));
    };

    /** 改阶段列表 + 把整份编辑态写进草稿（保存成功才清） */
    const applySteps = (next: StepDraft[]): void => {
        setSteps(next);
        flowDraft.setValue({ name: flowName, desc: flowDesc, steps: next });
    };

    const setStep = (index: number, patch: Partial<StepDraft>): void => {
        applySteps(steps.map((step, i) => (i === index ? { ...step, ...patch } : step)));
    };

    /** 拖动 / ↑↓ 都走这一个：把 from 挪到 to（插在 to 位置） */
    const moveStepTo = (from: number, to: number): void => {
        if (from < 0 || to < 0 || from >= steps.length || to >= steps.length || from === to) return;
        const next = [...steps];
        const [item] = next.splice(from, 1);
        if (item !== undefined) next.splice(to, 0, item);
        applySteps(next);
    };

    const specs = catalog?.specs ?? [];
    const flows = catalog?.flows ?? [];
    const currentSpec = specs.find((spec) => spec.id === specId);
    const currentFlow = flows.find((flow) => flow.id === flowId);
    const selectedSource = source?.find((file) => file.path === sourcePath);

    // 领域语义树（页面助手 / agent 靠它认控件；target = data-agent-id）
    const semantic: SemanticNode = {
        kind: 'region',
        id: 'flow-templates',
        domain: 'settings.flow',
        title: '工作流与规范',
        summary: `${String(specs.length)} 个工作规范 · ${String(flows.length)} 条工作流 · 当前：${{ flow: '工作流', spec: '工作规范', projects: '项目', settings: '全局设置' }[pane]}`,
        children: [
            {
                kind: 'list',
                id: 'flow.tree',
                title: '配置目录（左侧树）',
                summary: `工作流 ${String(flows.length)} 条 · 工作规范 ${String(specs.length)} 个`,
                items: [
                    { kind: 'item', id: 'tree.group.flows', title: '工作流', fields: [{ label: '数量', value: String(flows.length) }] },
                    { kind: 'item', id: 'tree.group.specs', title: '工作规范', fields: [{ label: '数量', value: String(specs.length) }] },
                    { kind: 'item', id: 'tree.group.projects', title: '项目', fields: [{ label: '数量', value: String(projects.length) }] },
                    { kind: 'item', id: 'tree.group.settings', title: '全局', fields: [{ label: '审批挡', value: settings?.approvalMode ?? 'auto' }] },
                ],
            },
            {
                kind: 'list',
                id: 'flow.flows',
                title: '工作流列表',
                summary: `${String(flows.length)} 条工作流`,
                actions: [{ title: '新建工作流', target: 'flow.new', disabled: busy }],
                items: flows.map((flow) => ({
                    kind: 'item' as const,
                    id: `flow:${flow.id}`,
                    title: flow.name,
                    fields: [
                        { label: 'id', value: flow.id },
                        ...(flow.desc !== undefined && flow.desc !== '' ? [{ label: '总描述', value: flow.desc }] : []),
                        ...(flow.builtin === true ? [{ label: '内置', value: '可改不可删' }] : []),
                        ...(flow.archived === true ? [{ label: '状态', value: '已归档' }] : []),
                    ],
                    actions: [{ title: '选中编辑', target: `flow.item.${flow.id}` }],
                })),
            },
            {
                kind: 'form',
                id: 'flow.details',
                title: creatingFlow ? '新建工作流' : '当前工作流',
                state: { editing: true, busy, creating: creatingFlow },
                fields: [
                    { label: '名称', value: flowName, target: 'flow.name', editable: !busy },
                    { label: '总描述', value: flowDesc, target: 'flow.desc', editable: !busy },
                    { label: '阶段', value: steps.map((step) => step.title || step.id).join(' → '), editable: !busy },
                ],
                actions: [
                    { title: creatingFlow ? '新建' : '保存', target: 'flow.save', disabled: busy },
                    ...(currentFlow === undefined
                        ? []
                        : [
                              currentFlow.archived === true
                                  ? { title: '取消归档', target: 'flow.unarchive', disabled: busy }
                                  : { title: '归档', target: 'flow.archive', disabled: busy },
                          ]),
                    ...(currentFlow?.builtin === true ? [{ title: '恢复默认', target: 'flow.reset', disabled: busy }] : []),
                ],
            },
            {
                kind: 'list',
                id: 'flow.steps',
                title: '阶段列表',
                summary: `${String(steps.length)} 步（按顺序推进；可拖动排序）`,
                actions: [{ title: '添加阶段', target: 'flow.step.add', disabled: busy }],
                items: steps.map((step, index) => ({
                    kind: 'item' as const,
                    id: step.id.trim() === '' ? `step-${String(index)}` : step.id,
                    title: step.title.trim() === '' ? step.id || `阶段 ${String(index + 1)}` : step.title,
                    fields: [
                        { label: 'id', value: step.id, target: `flow.step.${String(index)}.id`, editable: !busy },
                        { label: '标题', value: step.title, target: `flow.step.${String(index)}.title`, editable: !busy },
                        { label: '指令', value: step.hint, target: `flow.step.${String(index)}.hint`, editable: !busy },
                    ],
                    actions: [
                        { title: '上移', target: `flow.step.${String(index)}.up`, disabled: busy || index === 0 },
                        { title: '下移', target: `flow.step.${String(index)}.down`, disabled: busy || index === steps.length - 1 },
                        { title: '删除', target: `flow.step.${String(index)}.remove`, disabled: busy },
                    ],
                })),
            },
            {
                kind: 'list',
                id: 'flow.specs',
                title: '工作规范列表',
                summary: `${String(specs.length)} 个规范`,
                actions: [{ title: '新建规范', target: 'flow.spec.create', disabled: busy }],
                items: specs.map((spec) => ({
                    kind: 'item' as const,
                    id: `spec:${spec.id}`,
                    title: spec.name,
                    fields: [
                        { label: 'id', value: spec.id },
                        { label: '工作流数', value: String(spec.flows.length) },
                    ],
                    actions: [{ title: '选中查看', target: `flow.spec.${spec.id}` }],
                })),
            },
            {
                kind: 'form',
                id: 'flow.spec.details',
                title: '当前工作规范',
                state: { editing: true, busy },
                fields: [
                    { label: '名称', value: specName, target: 'flow.spec.name', editable: !busy },
                    { label: '包含工作流', value: specFlows.join(', '), editable: !busy },
                ],
                actions: [
                    { title: '保存规范', target: 'flow.spec.save', disabled: busy },
                    ...(currentSpec?.builtin === true
                        ? [{ title: '恢复默认', target: 'flow.spec.reset', disabled: busy }]
                        : [{ title: '删除规范', target: 'flow.spec.remove', disabled: busy }]),
                ],
            },
            {
                kind: 'list',
                id: 'flow.projects',
                title: '项目规范分配',
                summary: `${String(projects.length)} 个项目`,
                items: projects.map((project) => {
                    const fields = project as unknown as Record<string, unknown>;
                    const spec = specOfProject(catalog, fields['workSpecId'] as string | undefined);
                    return {
                        kind: 'item' as const,
                        id: `project:${project.id}`,
                        title: String(fields['name'] ?? project.id),
                        fields: [{ label: '工作规范', value: spec?.name ?? '（未选）' }],
                        actions: [{ title: '设置规范', target: `flow.project.${project.id}`, disabled: busy }],
                    };
                }),
            },
            {
                kind: 'form',
                id: 'flow.source',
                title: '源码视图',
                fields: [{ label: '视图', value: view }],
                actions: [{ title: view === 'source' ? '回到可视化' : '看源码', target: 'flow.source', disabled: false }],
            },
            {
                kind: 'form',
                id: 'flow.settings',
                title: '全局默认审批挡',
                fields: [{ label: 'approvalMode', value: settings?.approvalMode ?? 'auto' }],
                actions: [
                    { title: '自动挡', target: 'flow.settings.auto', disabled: busy || settings?.approvalMode === 'auto' },
                    { title: '人参与', target: 'flow.settings.human', disabled: busy || settings?.approvalMode === 'human' },
                ],
            },
        ],
    };
    useSemanticView(semantic);

    return (
        <div className="flex h-full min-h-0 min-w-0 flex-col gap-3 overflow-hidden p-4 text-sm">
            <div className="flex shrink-0 min-w-0 flex-wrap items-center gap-3">
                <h2 className="text-base font-semibold">工作流与规范</h2>
                <span className="text-xs text-muted-foreground">左侧树里选一项配置</span>
                <div className="ml-auto flex items-center gap-1">
                    <Button
                        size="xs"
                        variant={view === 'visual' ? 'default' : 'outline'}
                        data-agent-id="flow.source.visual"
                        onClick={() => setView('visual')}
                    >
                        可视化
                    </Button>
                    <Button
                        size="xs"
                        variant={view === 'source' ? 'default' : 'outline'}
                        data-agent-id="flow.source"
                        onClick={() => setView('source')}
                    >
                        源码
                    </Button>
                </div>
            </div>

            {note === null ? null : (
                <div
                    className={`shrink-0 rounded-md border px-2 py-1 text-xs ${note.error === true ? 'border-destructive/40 text-destructive' : 'border-border text-muted-foreground'}`}
                    data-flow-note
                >
                    {note.text}
                </div>
            )}

            {catalog === null ? (
                <div className="text-xs text-muted-foreground">读取中…</div>
            ) : view === 'source' ? (
                <div className="flex min-h-0 min-w-0 flex-1 gap-3">
                    <Card className="flex w-56 shrink-0 flex-col gap-1 overflow-auto p-2">
                        <div className="px-1 text-xs font-medium text-muted-foreground">落盘文件（&lt;home&gt;/flow）</div>
                        {source === null ? (
                            <div className="px-1 text-xs text-muted-foreground">读取中…</div>
                        ) : (
                            source.map((file) => (
                                <button
                                    key={file.path}
                                    type="button"
                                    data-agent-id={`flow.source.${file.path.replace(/[^a-z0-9]+/gi, '.')}`}
                                    onClick={() => setSourcePath(file.path)}
                                    className={`truncate rounded px-1.5 py-1 text-left text-xs ${
                                        sourcePath === file.path ? 'bg-muted font-medium' : 'text-muted-foreground hover:bg-muted/60'
                                    }`}
                                >
                                    {file.path}
                                </button>
                            ))
                        )}
                    </Card>
                    <Card className="flex min-h-0 min-w-0 flex-1 flex-col gap-1 p-2">
                        <div className="px-1 font-mono text-xs text-muted-foreground">{selectedSource?.path ?? '—'}</div>
                        <CodePane text={selectedSource?.content ?? ''} empty="没有文件" height="min-h-0 flex-1" />
                    </Card>
                </div>
            ) : (
                <div className="flex min-h-0 min-w-0 flex-1 gap-3">
                    {/* 左侧树形目录：工作流 / 工作规范 */}
                    <Card className="flex h-full w-60 shrink-0 flex-col gap-2 overflow-auto p-2 text-xs">
                        <div>
                            <div className="flex items-center gap-1 px-1 py-1 font-medium text-muted-foreground">
                                <span aria-hidden>▾</span>
                                <span>工作流</span>
                                <span className="ml-auto font-normal">{flows.length}</span>
                            </div>
                            <div className="ml-2 flex flex-col border-l border-border pl-1">
                                {flows.map((flow) => {
                                    const active = pane === 'flow' && !creatingFlow && flow.id === flowId;
                                    return (
                                        <button
                                            key={flow.id}
                                            type="button"
                                            data-agent-id={`flow.item.${flow.id}`}
                                            onClick={() => pickFlow(catalog, flow.id)}
                                            className={`flex min-w-0 items-center gap-1 rounded-md px-2 py-1.5 text-left ${
                                                active ? 'bg-muted font-medium' : 'text-muted-foreground hover:bg-muted/60'
                                            }`}
                                        >
                                            <span className="truncate">{flow.name}</span>
                                            {flow.archived === true ? (
                                                <span className="ml-auto shrink-0 text-muted-foreground">已归档</span>
                                            ) : null}
                                        </button>
                                    );
                                })}
                                <button
                                    type="button"
                                    data-agent-id="flow.new"
                                    disabled={busy}
                                    onClick={() => {
                                        setPane('flow');
                                        setCreatingFlow(true);
                                        setFlowId(undefined);
                                        flowAppliedFor.current = undefined;
                                        // 上次没建完的新工作流草稿还在 → 接着填
                                        const saved = draftValueOf(FLOWS_OWNER, flowFieldOf(undefined)) as FlowDraft | undefined;
                                        if (saved !== undefined && Array.isArray(saved.steps)) {
                                            setFlowName(saved.name);
                                            setFlowDesc(typeof saved.desc === 'string' ? saved.desc : '');
                                            setSteps(saved.steps);
                                        } else {
                                            setFlowName('');
                                            setFlowDesc('');
                                            setSteps([{ id: 'step-1', title: '', hint: '' }]);
                                        }
                                        setNote(null);
                                    }}
                                    className="rounded-md px-2 py-1.5 text-left text-muted-foreground hover:bg-muted/60"
                                >
                                    ＋ 新建工作流
                                </button>
                            </div>
                        </div>

                        <div className="border-t border-border pt-1">
                            <div className="flex items-center gap-1 px-1 py-1 font-medium text-muted-foreground">
                                <span aria-hidden>▾</span>
                                <span>工作规范</span>
                                <span className="ml-auto font-normal">{specs.length}</span>
                            </div>
                            <div className="ml-2 flex flex-col border-l border-border pl-1">
                                {specs.map((spec) => {
                                    const active = pane === 'spec' && !creatingSpec && spec.id === specId;
                                    return (
                                        <button
                                            key={spec.id}
                                            type="button"
                                            data-agent-id={`flow.spec.${spec.id}`}
                                            onClick={() => pickSpec(catalog, spec.id)}
                                            className={`flex min-w-0 items-center gap-1 rounded-md px-2 py-1.5 text-left ${
                                                active ? 'bg-muted font-medium' : 'text-muted-foreground hover:bg-muted/60'
                                            }`}
                                        >
                                            <span className="truncate">{spec.name}</span>
                                            {spec.builtin === true ? <span className="shrink-0 text-muted-foreground">·默认</span> : null}
                                            <span className="ml-auto shrink-0">{spec.flows.length}</span>
                                        </button>
                                    );
                                })}
                                <button
                                    type="button"
                                    data-agent-id="flow.spec.create"
                                    disabled={busy}
                                    onClick={() => {
                                        setPane('spec');
                                        setCreatingSpec(true);
                                        // 上次没建完的新规范草稿还在 → 恢复名称
                                        const saved = draftValueOf(FLOWS_OWNER, formField('spec-new')) as
                                            | { name?: unknown }
                                            | undefined;
                                        setNewSpecName(typeof saved?.name === 'string' ? saved.name : '');
                                        const first = flows.find((flow) => flow.archived !== true);
                                        setSpecFlows(first === undefined ? [] : [first.id]);
                                        setNote(null);
                                    }}
                                    className="rounded-md px-2 py-1.5 text-left text-muted-foreground hover:bg-muted/60"
                                >
                                    ＋ 新建工作规范
                                </button>
                            </div>
                        </div>

                        <div className="border-t border-border pt-1">
                            <div className="flex items-center gap-1 px-1 py-1 font-medium text-muted-foreground">
                                <span aria-hidden>▾</span>
                                <span>项目</span>
                                <span className="ml-auto font-normal">{projects.length}</span>
                            </div>
                            <div className="ml-2 flex flex-col border-l border-border pl-1">
                                <button
                                    type="button"
                                    data-agent-id="flow.project.page"
                                    onClick={() => setPane('projects')}
                                    className={`rounded-md px-2 py-1.5 text-left ${
                                        pane === 'projects' ? 'bg-muted font-medium' : 'text-muted-foreground hover:bg-muted/60'
                                    }`}
                                >
                                    项目的工作规范
                                </button>
                            </div>
                        </div>

                        <div className="border-t border-border pt-1">
                            <div className="flex items-center gap-1 px-1 py-1 font-medium text-muted-foreground">
                                <span aria-hidden>▾</span>
                                <span>全局</span>
                            </div>
                            <div className="ml-2 flex flex-col border-l border-border pl-1">
                                <button
                                    type="button"
                                    data-agent-id="flow.settings.page"
                                    onClick={() => setPane('settings')}
                                    className={`rounded-md px-2 py-1.5 text-left ${
                                        pane === 'settings' ? 'bg-muted font-medium' : 'text-muted-foreground hover:bg-muted/60'
                                    }`}
                                >
                                    默认审批挡
                                </button>
                            </div>
                        </div>
                    </Card>

                    {/* 右侧内容区 */}
                    <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-3 overflow-y-auto pr-1">
                        {pane === 'flow' ? (
                            <Card className="flex min-w-0 shrink-0 flex-col gap-3 p-3">
                                <div className="flex min-w-0 flex-wrap items-center gap-2">
                                    <span className="w-16 shrink-0 text-xs text-muted-foreground">名称</span>
                                    <Input
                                        data-agent-id="flow.name"
                                        value={flowName}
                                        onChange={(event) => {
                                            const next = event.target.value;
                                            setFlowName(next);
                                            flowDraft.setValue({ name: next, desc: flowDesc, steps });
                                        }}
                                        className="h-7 min-w-0 flex-1 text-xs"
                                    />
                                    {!creatingFlow && currentFlow?.builtin === true ? <Badge variant="secondary">内置</Badge> : null}
                                    {!creatingFlow && currentFlow?.archived === true ? <Badge variant="outline">已归档</Badge> : null}
                                    {!creatingFlow && flowId !== undefined ? (
                                        <span className="font-mono text-xs text-muted-foreground">{flowId}</span>
                                    ) : null}
                                </div>

                                <div className="flex min-w-0 items-start gap-2">
                                    <span className="w-16 shrink-0 pt-1 text-xs text-muted-foreground">总描述</span>
                                    <Textarea
                                        data-agent-id="flow.desc"
                                        placeholder="总描述（可放总 index skill 的引用文本 / 这条 flow 的总要点；清空 = 清掉）"
                                        value={flowDesc}
                                        onChange={(event) => {
                                            const next = event.target.value;
                                            setFlowDesc(next);
                                            flowDraft.setValue({ name: flowName, desc: next, steps });
                                        }}
                                        rows={2}
                                        className="min-h-12 min-w-0 flex-1 text-xs"
                                    />
                                </div>

                                <div className="flex flex-col gap-2">
                                    {steps.map((step, index) => (
                                        <div
                                            key={index}
                                            data-agent-id={`flow.step.card.${String(index)}`}
                                            draggable
                                            onDragStart={(event) => {
                                                setDragFrom(index);
                                                event.dataTransfer.effectAllowed = 'move';
                                                event.dataTransfer.setData('text/plain', String(index));
                                            }}
                                            onDragOver={(event) => {
                                                event.preventDefault();
                                                setDragOver(index);
                                            }}
                                            onDrop={(event) => {
                                                event.preventDefault();
                                                const raw = dragFrom ?? Number(event.dataTransfer.getData('text/plain'));
                                                moveStepTo(Number.isInteger(raw) ? raw : index, index);
                                                setDragFrom(null);
                                                setDragOver(null);
                                            }}
                                            onDragEnd={() => {
                                                setDragFrom(null);
                                                setDragOver(null);
                                            }}
                                            className={`flex min-w-0 flex-col gap-2 rounded-lg border bg-background p-2 ${
                                                dragOver === index ? 'border-foreground/40 ring-1 ring-foreground/20' : 'border-border'
                                            }`}
                                        >
                                            <div className="flex min-w-0 items-center gap-2">
                                                <span
                                                    className="cursor-grab select-none px-1 text-muted-foreground"
                                                    title="拖动排序"
                                                    aria-hidden
                                                >
                                                    ⠿
                                                </span>
                                                <span className="w-6 shrink-0 text-right text-xs font-medium text-muted-foreground">
                                                    {index + 1}
                                                </span>
                                                <Input
                                                    data-agent-id={`flow.step.${String(index)}.title`}
                                                    placeholder="阶段名（如 开发 / 自审）"
                                                    value={step.title}
                                                    onChange={(event) => setStep(index, { title: event.target.value })}
                                                    className="h-7 min-w-0 flex-1 text-xs"
                                                />
                                                <Input
                                                    data-agent-id={`flow.step.${String(index)}.id`}
                                                    placeholder="id（小写字母 / 数字 / 连字符）"
                                                    value={step.id}
                                                    onChange={(event) => setStep(index, { id: event.target.value })}
                                                    className="h-7 w-40 shrink-0 font-mono text-xs"
                                                />
                                                <Button
                                                    size="xs"
                                                    variant="ghost"
                                                    data-agent-id={`flow.step.${String(index)}.up`}
                                                    disabled={busy || index === 0}
                                                    title="上移"
                                                    onClick={() => moveStepTo(index, index - 1)}
                                                >
                                                    ↑
                                                </Button>
                                                <Button
                                                    size="xs"
                                                    variant="ghost"
                                                    data-agent-id={`flow.step.${String(index)}.down`}
                                                    disabled={busy || index === steps.length - 1}
                                                    title="下移"
                                                    onClick={() => moveStepTo(index, index + 1)}
                                                >
                                                    ↓
                                                </Button>
                                                <Button
                                                    size="xs"
                                                    variant="ghost"
                                                    data-agent-id={`flow.step.${String(index)}.remove`}
                                                    title="删除这个阶段"
                                                    onClick={() => applySteps(steps.filter((_, i) => i !== index))}
                                                >
                                                    删除
                                                </Button>
                                            </div>
                                            <Textarea
                                                data-agent-id={`flow.step.${String(index)}.hint`}
                                                placeholder="阶段指令：告诉 agent 这一步做什么 / 做到什么算完成（可多行）"
                                                value={step.hint}
                                                onChange={(event) => setStep(index, { hint: event.target.value })}
                                                rows={2}
                                                className="min-h-16 font-mono text-xs"
                                            />
                                        </div>
                                    ))}
                                    <button
                                        type="button"
                                        data-agent-id="flow.step.add"
                                        disabled={busy}
                                        onClick={() => applySteps([...steps, { id: '', title: '', hint: '' }])}
                                        className="rounded-lg border border-dashed border-border px-2 py-2 text-xs text-muted-foreground hover:bg-muted/60"
                                    >
                                        ＋ 添加阶段
                                    </button>
                                </div>

                                <div className="flex min-w-0 flex-wrap items-center gap-2 border-t border-border pt-2">
                                    <Button size="sm" data-agent-id="flow.save" disabled={busy || flowName.trim() === ''} onClick={saveFlow}>
                                        {creatingFlow ? '新建工作流' : '保存工作流'}
                                    </Button>
                                    {!creatingFlow && currentFlow !== undefined ? (
                                        <>
                                            {currentFlow.archived === true ? (
                                                <Button
                                                    size="sm"
                                                    variant="outline"
                                                    data-agent-id="flow.unarchive"
                                                    disabled={busy}
                                                    onClick={() => archiveFlow(false)}
                                                >
                                                    取消归档
                                                </Button>
                                            ) : (
                                                <Button
                                                    size="sm"
                                                    variant="outline"
                                                    data-agent-id="flow.archive"
                                                    disabled={busy}
                                                    onClick={() => archiveFlow(true)}
                                                >
                                                    归档
                                                </Button>
                                            )}
                                            {currentFlow.builtin === true ? (
                                                <Button
                                                    size="sm"
                                                    variant="ghost"
                                                    data-agent-id="flow.reset"
                                                    disabled={busy}
                                                    onClick={resetFlow}
                                                >
                                                    恢复默认
                                                </Button>
                                            ) : null}
                                        </>
                                    ) : null}
                                </div>
                            </Card>
                        ) : pane === 'projects' ? (
                            <Card className="flex min-w-0 shrink-0 flex-col gap-2 p-3">
                                <div className="text-xs font-medium text-muted-foreground">项目的工作规范</div>
                                {projects.length === 0 ? (
                                    <div className="text-xs text-muted-foreground">还没有项目</div>
                                ) : (
                                    <Table>
                                        <TableHeader>
                                            <TableRow>
                                                <TableHead>项目</TableHead>
                                                <TableHead>目录</TableHead>
                                                <TableHead>工作规范</TableHead>
                                            </TableRow>
                                        </TableHeader>
                                        <TableBody>
                                            {projects.map((project) => {
                                                const fields = project as unknown as Record<string, unknown>;
                                                const projectSpec = specOfProject(
                                                    catalog,
                                                    typeof fields['workSpecId'] === 'string'
                                                        ? (fields['workSpecId'] as string)
                                                        : null,
                                                );
                                                return (
                                                    <TableRow key={project.id}>
                                                        <TableCell className="font-medium">
                                                            {String(fields['name'] ?? project.id)}
                                                        </TableCell>
                                                        <TableCell className="font-mono text-xs text-muted-foreground">
                                                            {String(fields['dir'] ?? '—')}
                                                        </TableCell>
                                                        <TableCell>
                                                            <Select
                                                                items={specs.map((spec) => ({ value: spec.id, label: spec.name }))}
                                                                value={projectSpec?.id ?? ''}
                                                                onValueChange={(next) => assignProjectSpec(project.id, String(next))}
                                                            >
                                                                <SelectTrigger
                                                                    size="sm"
                                                                    className="w-48"
                                                                    aria-label={`项目 ${String(fields['name'] ?? project.id)} 的工作规范`}
                                                                    data-agent-id={`flow.project.${project.id}`}
                                                                >
                                                                    <SelectValue />
                                                                </SelectTrigger>
                                                                <SelectContent>
                                                                    {specs.map((spec) => (
                                                                        <SelectItem key={spec.id} value={spec.id}>
                                                                            {spec.name}
                                                                        </SelectItem>
                                                                    ))}
                                                                </SelectContent>
                                                            </Select>
                                                        </TableCell>
                                                    </TableRow>
                                                );
                                            })}
                                        </TableBody>
                                    </Table>
                                )}
                            </Card>
                        ) : pane === 'settings' ? (
                            <Card className="flex min-w-0 shrink-0 flex-col gap-2 p-3 text-xs">
                                <div className="text-sm font-medium">全局默认审批挡</div>
                                <p className="leading-relaxed text-muted-foreground">
                                    全局只有一个默认挡位；任务可在任务页单独覆写（「跟随全局」= 用这里的值）。
                                </p>
                                <div className="flex items-center gap-1">
                                    <Button
                                        size="xs"
                                        variant={settings?.approvalMode === 'human' ? 'outline' : 'default'}
                                        data-agent-id="flow.settings.auto"
                                        disabled={busy || settings?.approvalMode === 'auto'}
                                        onClick={() => saveApprovalMode('auto')}
                                    >
                                        自动挡
                                    </Button>
                                    <Button
                                        size="xs"
                                        variant={settings?.approvalMode === 'human' ? 'default' : 'outline'}
                                        data-agent-id="flow.settings.human"
                                        disabled={busy || settings?.approvalMode === 'human'}
                                        onClick={() => saveApprovalMode('human')}
                                    >
                                        人参与
                                    </Button>
                                </div>
                                <p className="leading-relaxed text-muted-foreground">
                                    自动挡：条件满足时系统自动验收 + 归档（不用等人）；人接管：等人点验收。
                                    项目级开关见「设置 → 审批」（生效顺序 Work → project bot → 全局）。
                                </p>
                            </Card>
                        ) : creatingSpec ? (
                            <Card className="flex min-w-0 shrink-0 flex-col gap-3 p-3">
                                <div className="text-xs font-medium text-muted-foreground">新建工作规范</div>
                                <div className="flex min-w-0 items-center gap-2">
                                    <span className="w-16 shrink-0 text-xs text-muted-foreground">名称</span>
                                    <Input
                                        data-agent-id="flow.spec.create.name"
                                        placeholder="规范名称（如 默认规范 / 金融）"
                                        value={newSpecName}
                                        onChange={(event) => {
                                            setNewSpecName(event.target.value);
                                            newSpecDraft.setValue({ name: event.target.value });
                                        }}
                                        className="h-7 min-w-0 flex-1 text-xs"
                                    />
                                </div>
                                <div className="flex min-w-0 flex-wrap items-center gap-1">
                                    <span className="mr-1 text-xs text-muted-foreground">包含流</span>
                                    {flows.map((flow) => {
                                        const on = specFlows.includes(flow.id);
                                        return (
                                            <button
                                                key={flow.id}
                                                type="button"
                                                onClick={() => toggleSpecFlow(flow.id)}
                                                className={`rounded-md border px-1.5 py-0.5 text-xs ${
                                                    on
                                                        ? 'border-foreground/30 bg-foreground/10 text-foreground'
                                                        : 'border-border text-muted-foreground hover:bg-muted'
                                                }`}
                                            >
                                                {flow.name}
                                                {flow.archived === true ? '（已归档）' : ''}
                                            </button>
                                        );
                                    })}
                                </div>
                                <div className="flex items-center gap-2">
                                    <Button size="sm" data-agent-id="flow.spec.create.submit" disabled={busy || newSpecName.trim() === ''} onClick={createSpec}>
                                        创建工作规范
                                    </Button>
                                    <Button
                                        size="sm"
                                        variant="ghost"
                                        onClick={() => {
                                            newSpecDraft.clear();
                                            setCreatingSpec(false);
                                        }}
                                    >
                                        取消
                                    </Button>
                                </div>
                            </Card>
                        ) : (
                            <>
                                <Card className="flex min-w-0 shrink-0 flex-col gap-2 p-3">
                                    <div className="flex min-w-0 items-center gap-2">
                                        <span className="w-16 shrink-0 text-xs text-muted-foreground">规范</span>
                                        <Input
                                            data-agent-id="flow.spec.name"
                                            value={specName}
                                            onChange={(event) => {
                                                setSpecName(event.target.value);
                                                specDraft.setValue({ name: event.target.value, flows: specFlows });
                                            }}
                                            className="h-7 min-w-0 flex-1 text-xs"
                                        />
                                        <Button size="xs" data-agent-id="flow.spec.save" disabled={busy || specId === undefined} onClick={saveSpec}>
                                            保存规范
                                        </Button>
                                        {currentSpec?.builtin === true ? (
                                            <Button size="xs" variant="ghost" data-agent-id="flow.spec.reset" disabled={busy} onClick={resetSpec}>
                                                恢复默认
                                            </Button>
                                        ) : (
                                            <Button
                                                size="xs"
                                                variant="ghost"
                                                data-agent-id="flow.spec.remove"
                                                disabled={busy || specId === undefined}
                                                onClick={removeSpec}
                                            >
                                                删除
                                            </Button>
                                        )}
                                    </div>
                                    <div className="flex min-w-0 flex-wrap items-center gap-1 border-t border-border pt-2">
                                        <span className="mr-1 text-xs text-muted-foreground">包含流</span>
                                        {flows.map((flow) => {
                                            const on = specFlows.includes(flow.id);
                                            return (
                                                <button
                                                    key={flow.id}
                                                    type="button"
                                                    data-agent-id={`flow.spec.flow.${flow.id}`}
                                                    onClick={() => toggleSpecFlow(flow.id)}
                                                    className={`rounded-md border px-1.5 py-0.5 text-xs ${
                                                        on
                                                            ? 'border-foreground/30 bg-foreground/10 text-foreground'
                                                            : 'border-border text-muted-foreground hover:bg-muted'
                                                    }`}
                                                >
                                                    {flow.name}
                                                    {flow.archived === true ? '（已归档）' : ''}
                                                </button>
                                            );
                                        })}
                                    </div>
                                </Card>

                            </>
                        )}
                    </div>
                </div>
            )}
        </div>
    );
}
