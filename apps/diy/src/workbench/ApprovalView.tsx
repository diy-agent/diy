// ApprovalView.tsx —— 「设置 → 审批」页（2026-12-30 Work #276）。
//
// 两级开关：
//   · 全局默认审批挡（`<home>/flow/settings.json` 的 approvalMode；默认 auto）；
//   · 每个 project bot 的覆盖（`agent_bots.approval_mode`：跟随全局 / auto / human）。
// 生效顺序：Work 覆写 → project bot → 全局 → 'auto'（纯函数 `resolveApprovalMode`）。
//
// 语义（2026-12-30 用户）：
//   · auto 自动挡：满足条件时系统自动验收 + 归档（不等人）；
//   · human 人接管：等人点「验收 / 打回」。
//
// 读全局走 `diy.flows.settings`（沿用既有全局审批设置 RPC，不另开一份真源）；
// 写 project bot 走 `diy.projects.update({ approvalMode })`（null = 跟随全局）。

import { actions, diy, useChats } from '@diy-agent/entity-chat';
import type { ApprovalMode } from '@diy-agent/protocol';
import { useSemanticView, type SemanticNode } from '@diy-agent/workbench-shell';
import * as React from 'react';

import {
    Badge,
    Button,
    Card,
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
} from '@diy-agent/ui-shadcn';

const FOLLOW = 'follow';
const fmtError = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));

export function ApprovalView(): React.JSX.Element {
    const chats = useChats();
    const projects = chats.filter((chat) => chat.type === 'project');
    const [globalMode, setGlobalMode] = React.useState<ApprovalMode>('auto');
    const [busy, setBusy] = React.useState(false);
    const [note, setNote] = React.useState<{ text: string; error?: boolean } | null>(null);

    React.useEffect(() => {
        let alive = true;
        void diy.flows.settings().then(
            (settings) => {
                if (alive) setGlobalMode(settings.approvalMode);
            },
            () => undefined,
        );
        return () => {
            alive = false;
        };
    }, []);

    const saveGlobal = (mode: ApprovalMode): void => {
        if (busy || globalMode === mode) return;
        setBusy(true);
        setNote(null);
        void diy.flows.saveSettings({ approvalMode: mode }).then(
            (settings) => {
                setBusy(false);
                setGlobalMode(settings.approvalMode);
                setNote({ text: `全局默认审批挡：${mode === 'auto' ? '自动挡（系统自动验收归档）' : '人接管（等人验收）'}` });
            },
            (cause: unknown) => {
                setBusy(false);
                setNote({ text: fmtError(cause), error: true });
            },
        );
    };

    const saveProject = (projectId: string, next: ApprovalMode | null): void => {
        if (busy) return;
        setBusy(true);
        setNote(null);
        void diy.projects
            .update({ id: projectId, approvalMode: next })
            .then(
                () => {
                    setBusy(false);
                    setNote({
                        text: `已更新项目 bot 审批挡：${next === null ? '跟随全局' : next === 'auto' ? '自动挡' : '人接管'}`,
                    });
                    void actions.refresh();
                },
                (cause: unknown) => {
                    setBusy(false);
                    setNote({ text: fmtError(cause), error: true });
                },
            );
    };

    const semantic: SemanticNode = {
        kind: 'region',
        id: 'approval-settings',
        domain: 'settings.approval',
        title: '审批',
        summary: `全局 ${globalMode === 'auto' ? '自动挡' : '人接管'} · ${String(projects.length)} 个项目`,
        children: [
            {
                kind: 'form',
                id: 'approval.global',
                title: '全局默认审批挡',
                fields: [{ label: 'approvalMode', value: globalMode }],
                actions: [
                    { title: '自动挡', target: 'approval.settings.auto', disabled: busy || globalMode === 'auto' },
                    { title: '人接管', target: 'approval.settings.human', disabled: busy || globalMode === 'human' },
                ],
            },
            {
                kind: 'list',
                id: 'approval.projects',
                title: '项目 bot 审批挡',
                summary: `${String(projects.length)} 个项目`,
                items: projects.map((project) => {
                    const fields = project as unknown as Record<string, unknown>;
                    const override =
                        fields['approvalMode'] === 'auto' || fields['approvalMode'] === 'human'
                            ? (fields['approvalMode'] as ApprovalMode)
                            : null;
                    const effective = override ?? globalMode;
                    return {
                        kind: 'item' as const,
                        id: `project:${project.id}`,
                        title: String(fields['name'] ?? project.id),
                        fields: [
                            { label: '覆写', value: override ?? '跟随全局' },
                            { label: '生效', value: effective },
                        ],
                        actions: [
                            { title: '跟随全局', target: `approval.project.${project.id}.follow`, disabled: busy },
                            { title: '自动挡', target: `approval.project.${project.id}.auto`, disabled: busy },
                            { title: '人接管', target: `approval.project.${project.id}.human`, disabled: busy },
                        ],
                    };
                }),
            },
        ],
    };
    useSemanticView(semantic);

    return (
        <div className="flex h-full min-h-0 min-w-0 flex-col gap-3 overflow-auto p-4 text-sm">
            <h2 className="text-base font-semibold">审批</h2>
            <p className="text-xs leading-relaxed text-muted-foreground">
                生效顺序：Work 覆写 → project bot → 全局 → 自动挡。自动挡：条件满足（WorkItem 全部 done / closed、flow
                走完、无在办委派）时系统自动验收并归档，不用等人；人接管：等人点「验收 / 打回」。
            </p>

            <Card className="flex flex-col gap-2 p-3 text-xs">
                <div className="text-sm font-medium">全局默认审批挡</div>
                <div className="flex items-center gap-2">
                    <Button
                        size="xs"
                        variant={globalMode === 'auto' ? 'default' : 'outline'}
                        data-agent-id="approval.settings.auto"
                        disabled={busy || globalMode === 'auto'}
                        onClick={() => saveGlobal('auto')}
                    >
                        自动挡
                    </Button>
                    <Button
                        size="xs"
                        variant={globalMode === 'human' ? 'default' : 'outline'}
                        data-agent-id="approval.settings.human"
                        disabled={busy || globalMode === 'human'}
                        onClick={() => saveGlobal('human')}
                    >
                        人接管
                    </Button>
                    <Badge variant="secondary">当前：{globalMode === 'auto' ? '自动挡' : '人接管'}</Badge>
                </div>
                <p className="leading-relaxed text-muted-foreground">
                    默认自动挡：bot 把 WorkItem 全部标 done 后系统自动验收归档（不会再堆着等人）；切到人接管则只等人处理。
                </p>
            </Card>

            <Card className="flex flex-col gap-2 p-3 text-xs">
                <div className="text-sm font-medium">项目 bot 审批挡</div>
                {projects.length === 0 ? (
                    <div className="text-xs text-muted-foreground">还没有项目</div>
                ) : (
                    <Table>
                        <TableHeader>
                            <TableRow>
                                <TableHead>项目</TableHead>
                                <TableHead>目录</TableHead>
                                <TableHead>审批挡</TableHead>
                                <TableHead>生效</TableHead>
                            </TableRow>
                        </TableHeader>
                        <TableBody>
                            {projects.map((project) => {
                                const fields = project as unknown as Record<string, unknown>;
                                const override =
                                    fields['approvalMode'] === 'auto' || fields['approvalMode'] === 'human'
                                        ? (fields['approvalMode'] as ApprovalMode)
                                        : null;
                                const effective = override ?? globalMode;
                                const value = override ?? FOLLOW;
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
                                                items={[
                                                    { value: FOLLOW, label: '跟随全局' },
                                                    { value: 'auto', label: '自动挡' },
                                                    { value: 'human', label: '人接管' },
                                                ]}
                                                value={value}
                                                onValueChange={(next) =>
                                                    saveProject(
                                                        project.id,
                                                        next === FOLLOW ? null : (String(next) as ApprovalMode),
                                                    )
                                                }
                                            >
                                                <SelectTrigger
                                                    size="sm"
                                                    className="w-40"
                                                    aria-label={`项目 ${String(fields['name'] ?? project.id)} 的审批挡`}
                                                    data-agent-id={`approval.project.${project.id}`}
                                                >
                                                    <SelectValue />
                                                </SelectTrigger>
                                                <SelectContent>
                                                    <SelectItem value={FOLLOW}>跟随全局</SelectItem>
                                                    <SelectItem value="auto">自动挡</SelectItem>
                                                    <SelectItem value="human">人接管</SelectItem>
                                                </SelectContent>
                                            </Select>
                                        </TableCell>
                                        <TableCell>
                                            <Badge variant={effective === 'auto' ? 'default' : 'secondary'}>
                                                {effective === 'auto' ? '自动挡' : '人接管'}
                                            </Badge>
                                        </TableCell>
                                    </TableRow>
                                );
                            })}
                        </TableBody>
                    </Table>
                )}
            </Card>

            {note === null ? null : (
                <p className={note.error === true ? 'text-destructive' : 'text-muted-foreground'}>{note.text}</p>
            )}
        </div>
    );
}
