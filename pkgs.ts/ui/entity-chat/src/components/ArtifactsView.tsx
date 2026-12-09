// ArtifactsView —— 任务的「产物」**独立视图**（2026-11-30 用户裁：A 默认，B/C/D/E 可切换）。
//
// ── 为什么要有这一页 ──
// 产物原先只出现在「点开某条需求」的详情里 —— 藏的层级太低：一条 lab 地址要「目标 → 某条需求 →
// 产物块」三次点击才看得到，而它其实是**整个任务共用**的东西。用户 2026-11-30：
// 「产物对一个 work/task 应该加个 view，展示所有产物……展示的层级过低无法找到」。
//
// ── 五种形态（同一份数据，切的是「按什么找」）──
//   A 列表    —— 默认。按时间倒序一行一条：种类 · 短描述 + 地址 · 归属 · 状态
//   B 归属    —— 目标/需求分组：回答「这条需求产出了什么」
//   C 种类    —— 服务 / 文档 / 证据 / 图 / 报告：回答「我要打开那个 lab」
//   D 路径    —— 文档按目录、服务按 host:port：顺手暴露重复产物
//   E 卡片    —— 产物少时好看；标题 + 地址 + 归属
//
// ── 完成即隐藏 ──
// 所属需求/目标 `done` 的产物默认不铺（完成的东西是证据，不是待办）；右上角开关可以找回。
import * as React from 'react';

import type { UnitArtifact } from '@diy-agent/chat-transport-rpc';

import { roomTitle, type Room } from '../model';
import { useRoomArtifacts } from '../useUnitArtifacts';
import { ArtifactRow, kindLabel } from './ArtifactRow';
import { unitStatusMeta } from './unitStatus';

const FORMS = [
    { id: 'list', label: '列表' },
    { id: 'unit', label: '按归属' },
    { id: 'kind', label: '按种类' },
    { id: 'path', label: '按路径' },
    { id: 'card', label: '卡片' },
] as const;
type Form = (typeof FORMS)[number]['id'];

/** 种类分组的固定顺序（服务在最前：人最常要的是「打开那个 lab」） */
const KIND_ORDER: UnitArtifact['kind'][] = ['service', 'doc', 'evidence', 'image', 'report', 'link'];

function byNewest(a: UnitArtifact, b: UnitArtifact): number {
    return b.createdAt - a.createdAt;
}

function GroupHeader({ title, note, count }: { title: string; note?: string; count: number }): React.JSX.Element {
    return (
        <div className="flex items-baseline gap-2 border-b border-border bg-muted/40 px-2 py-1 text-[10px] text-muted-foreground">
            <span className="truncate font-medium text-foreground">{title}</span>
            {note !== undefined && note !== '' && <span className="shrink-0">{note}</span>}
            <span className="ml-auto shrink-0 tabular-nums">{count}</span>
        </div>
    );
}

function ListBody({ rows }: { rows: UnitArtifact[] }): React.JSX.Element {
    return (
        <div className="flex flex-col">
            {rows.map((artifact) => (
                <ArtifactRow key={artifact.id} artifact={artifact} />
            ))}
        </div>
    );
}

function UnitBody({ rows }: { rows: UnitArtifact[] }): React.JSX.Element {
    const groups = new Map<string, UnitArtifact[]>();
    for (const artifact of rows) {
        const key = artifact.unitId === '' ? '' : artifact.unitId;
        const list = groups.get(key) ?? [];
        list.push(artifact);
        groups.set(key, list);
    }
    const keys = [...groups.keys()].sort((a, b) => a.localeCompare(b));
    return (
        <div className="flex flex-col">
            {keys.map((key) => {
                const list = groups.get(key) ?? [];
                const first = list[0];
                const title = first?.unitTitle !== undefined && first.unitTitle !== '' ? first.unitTitle : key;
                const status = unitStatusMeta(first?.unitStatus ?? 'open').label;
                return (
                    <div key={key === '' ? '__room__' : key}>
                        <GroupHeader title={title} note={status} count={list.length} />
                        <ListBody rows={list} />
                    </div>
                );
            })}
        </div>
    );
}

function KindBody({ rows }: { rows: UnitArtifact[] }): React.JSX.Element {
    return (
        <div className="flex flex-col">
            {KIND_ORDER.map((kind) => {
                const list = rows.filter((artifact) => artifact.kind === kind);
                if (list.length === 0) return null;
                return (
                    <div key={kind}>
                        <GroupHeader title={kindLabel(kind)} count={list.length} />
                        <ListBody rows={list} />
                    </div>
                );
            })}
        </div>
    );
}

/** 路径 → 分组键：文档按目录、服务/证据按 host */
function pathKeyOf(artifact: UnitArtifact): string {
    if (artifact.kind === 'service' || artifact.kind === 'evidence') {
        if (artifact.url.startsWith('http')) {
            try {
                return `${new URL(artifact.url).host}`;
            } catch {
                return '(坏地址)';
            }
        }
    }
    const parts = artifact.url.split('/');
    return parts.length > 1 ? `${parts.slice(0, -1).join('/')}/` : '(仓库根)';
}

function PathBody({ rows }: { rows: UnitArtifact[] }): React.JSX.Element {
    const groups = new Map<string, UnitArtifact[]>();
    for (const artifact of rows) {
        const key = pathKeyOf(artifact);
        const list = groups.get(key) ?? [];
        list.push(artifact);
        groups.set(key, list);
    }
    const keys = [...groups.keys()].sort((a, b) => a.localeCompare(b));
    return (
        <div className="flex flex-col">
            {keys.map((key) => {
                const list = groups.get(key) ?? [];
                return (
                    <div key={key}>
                        <GroupHeader title={key} count={list.length} />
                        <ListBody rows={list} />
                    </div>
                );
            })}
        </div>
    );
}

function CardBody({ rows }: { rows: UnitArtifact[] }): React.JSX.Element {
    return (
        <div className="grid grid-cols-1 gap-2 p-2 md:grid-cols-2">
            {rows.map((artifact) => (
                <div key={artifact.id} className="min-w-0 rounded-lg border border-border p-2">
                    <div className="flex items-baseline gap-1.5">
                        <span className="shrink-0 text-[10px] text-muted-foreground">{kindLabel(artifact.kind)}</span>
                        <span className="min-w-0 flex-1 truncate text-[12px] font-medium">
                            {artifact.title !== '' ? artifact.title : artifact.label}
                        </span>
                    </div>
                    <div className="mt-1 truncate text-[10px] text-muted-foreground" title={artifact.url}>
                        {artifact.url}
                    </div>
                    <div className="mt-1 flex items-baseline gap-1.5 text-[10px] text-muted-foreground">
                        <span className="truncate">
                            {artifact.unitId === '' ? '任务级' : artifact.unitTitle || artifact.unitId}
                        </span>
                        {artifact.status === 'gone' && <span className="ml-auto shrink-0">已失效</span>}
                    </div>
                </div>
            ))}
        </div>
    );
}

export function ArtifactsView({ room }: { room: Room }): React.JSX.Element {
    const [form, setForm] = React.useState<Form>('list');
    const [showDone, setShowDone] = React.useState(false);
    const { rows, error } = useRoomArtifacts(room.id);

    // 2026-11-30 用户裁：**没有全局产物了** —— 必须有归属（挂在某条目标/需求下）。
    // 存量里 `unitId === ''` 的是旧规则留下的（自动捕获只认「当时有 doing」），只当历史，不再铺。
    const owned = rows.filter((artifact) => artifact.unitId !== '');
    // 完成即隐藏：所属需求 closed 的产物默认不铺（开关可找回）
    const visible = owned.filter((artifact) => showDone || artifact.unitStatus !== 'closed').sort(byNewest);
    const hiddenCount = owned.length - visible.length;

    return (
        <div className="flex min-h-0 flex-col">
            <div className="flex items-center gap-2 border-b border-border px-3 py-1.5">
                <span className="min-w-0 truncate text-[12px] font-medium text-foreground">{roomTitle(room)}</span>
                <span className="flex shrink-0 items-baseline gap-x-2 text-[11px] text-muted-foreground">
                    <span>产物 {visible.length}</span>
                    {hiddenCount > 0 && <span>已完成 {hiddenCount} 已收起</span>}
                </span>
                <div className="ml-auto flex shrink-0 items-center gap-1">
                    {FORMS.map((item) => (
                        <button
                            key={item.id}
                            type="button"
                            onClick={() => setForm(item.id)}
                            aria-pressed={form === item.id}
                            className={`rounded border px-1.5 py-0.5 text-[10px] ${
                                form === item.id
                                    ? 'border-sky-500/40 bg-sky-500/10 text-sky-500'
                                    : 'border-border text-muted-foreground hover:bg-muted'
                            }`}
                        >
                            {item.label}
                        </button>
                    ))}
                    <button
                        type="button"
                        onClick={() => setShowDone((prev) => !prev)}
                        aria-pressed={showDone}
                        title="已完成的目标/需求名下的产物默认收起"
                        className={`rounded border px-1.5 py-0.5 text-[10px] ${
                            showDone
                                ? 'border-sky-500/40 bg-sky-500/10 text-sky-500'
                                : 'border-border text-muted-foreground hover:bg-muted'
                        }`}
                    >
                        显示已完成
                    </button>
                </div>
            </div>

            <div className="min-h-0 flex-1 overflow-auto">
                {error !== null && <div className="p-3 text-[11px] text-red-500">{error}</div>}
                {owned.length === 0 && (
                    <div className="p-3 text-[11px] text-muted-foreground">
                        这个任务还没有产物。产物**必须挂在某条目标/需求下**：agent 在做某条需求时起 lab / 写文档 / 贴
                        PR， 宿主会自动挂到它名下；也可以让它用 `work_artifact` 显式挂一条。
                    </div>
                )}
                {visible.length > 0 && form === 'list' && <ListBody rows={visible} />}
                {visible.length > 0 && form === 'unit' && <UnitBody rows={visible} />}
                {visible.length > 0 && form === 'kind' && <KindBody rows={visible} />}
                {visible.length > 0 && form === 'path' && <PathBody rows={visible} />}
                {visible.length > 0 && form === 'card' && <CardBody rows={visible} />}
            </div>
        </div>
    );
}
