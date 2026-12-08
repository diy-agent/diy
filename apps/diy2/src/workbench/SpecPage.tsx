// SpecPage.tsx —— 「工作流定义」页（2026-12-06，u155）。
//
// 用户要的两种形式：
//   · **可视化**：阶段序列一眼看懂（每段的 executor：谁执行、要不要等你）
//   · **源码**：同一份定义的 yaml 原文，可看可改
//
// 为什么两种都要、而不是只留一种：
//   可视化回答「这个流程长什么样」（人对齐用），源码回答「到底发了什么指令」
//   （精确改 / 贴给别人 / 进 git）。它们不是两个功能，是**同一份数据的两种投影**。
//
// 数据源：`diy2.flow.specList` / `specGet`。真源是 `flow_specs` 表（改过的）+ 内置常量
// （`BUILTIN_FLOWS`，specGet 会回落）。所以这里既能看见改过的，也能看见出厂就有的。

import * as React from 'react';

import { diy2, useAddress } from '@diy-agent/entity-chat';
import { Badge, Button, ScrollArea, Separator, Tabs, TabsContent, TabsList, TabsTrigger } from '@diy-agent/ui-shadcn';

import type { StageExecutor } from './executor';
import { stageSemantics } from './flowStageText';

interface Stage {
    id: string;
    name: string;
    /** 谁执行（`{ type, data }` 判别式联合；`actor` / `advance` 已于 2026-12-08 删除） */
    executor: StageExecutor;
}

interface SpecDetail {
    id: string;
    name: string;
    stages: Stage[];
    version: number;
    builtin: boolean;
}

interface SpecRow {
    id: string;
    name: string;
    version: number;
    builtin: boolean;
    stageCount: number;
    updatedAt: number;
}

/**
 * 把 spec 渲染成 yaml。
 *
 * 为什么是 yaml 而不是 json：用户原话是要「源码形式」，而这个仓库里
 * 配置类东西（model.yaml / app.yaml）一律 yaml —— 人读、能 diff、能贴进 PR。
 * 注意这里**只渲染、不反向解析**（编辑那半在 u156）：改源码要能保存回库，
 * 那时才需要 parse，现在先不写一个半吊子的解析器。
 */
function toYaml(spec: SpecDetail): string {
    const lines: string[] = [`# spec: ${spec.id}${spec.builtin ? '（内置）' : ''}`, `name: ${spec.name}`, 'stages:'];
    for (const stage of spec.stages) {
        lines.push(`  - id: ${stage.id}`);
        lines.push(`    name: ${stage.name}`);
        lines.push('    executor:');
        lines.push(`      type: ${stage.executor.type}`);
        /*
         * 只有 bot 有 `data`（人阶段没有可指令的东西、终点根本不执行）。
         * `use` 一律写出来：缺省值是 owner，但「这个节点是专建 bot 还是复用工作流助手」
         * 正是人读这份 yaml 时最想知道的一件事，不该靠「没写 = 缺省」去推。
         */
        if (stage.executor.type === 'bot') {
            lines.push('      data:');
            lines.push(`        use: ${stage.executor.data.use ?? 'owner'}`);
            if (stage.executor.data.instruction !== '') {
                // 指令里可能有换行：yaml 的 `|` 块标量能原样保留
                lines.push('        instruction: |');
                for (const line of stage.executor.data.instruction.split('\n')) {
                    lines.push(`          ${line}`);
                }
            }
        }
    }
    return lines.join('\n');
}

export function SpecPage() {
    const address = useAddress();
    const [rows, setRows] = React.useState<SpecRow[]>([]);
    const [detail, setDetail] = React.useState<SpecDetail | null>(null);
    const [error, setError] = React.useState('');
    const [loading, setLoading] = React.useState(true);

    // 列表：每次挂载拉一次。spec 变化不频繁，不做轮询（改了会撞上 u156 的保存动作）
    React.useEffect(() => {
        let alive = true;
        void diy2.flow
            .specList()
            .then((result) => {
                if (!alive) return;
                const data = result as { specs?: SpecRow[]; builtin?: { id: string; name: string }[] };
                // 内置的也要出现在列表里（库里没有时它们仍可用）—— 界面上要能看到全部可选
                const stored = data.specs ?? [];
                const builtinRows: SpecRow[] = (data.builtin ?? [])
                    .filter((item) => !stored.some((row) => row.id === item.id))
                    .map((item) => ({
                        id: item.id,
                        name: item.name,
                        version: 0,
                        builtin: true,
                        stageCount: -1, // 还没取详情，先标成「未知」
                        updatedAt: 0,
                    }));
                setRows([...stored, ...builtinRows]);
            })
            .catch((cause: unknown) => {
                if (alive) setError(cause instanceof Error ? cause.message : String(cause));
            })
            .finally(() => {
                if (alive) setLoading(false);
            });
        return () => {
            alive = false;
        };
    }, []);

    // 选中哪一份：地址里的 id 优先；没有就落第一份（列表到了之后）
    const wanted = address.id === '' ? undefined : address.id;
    const selected = wanted ?? rows[0]?.id;

    React.useEffect(() => {
        if (selected === undefined || selected === '') return;
        let alive = true;
        void diy2.flow
            .specGet(selected)
            .then((result) => {
                if (alive) setDetail(result as SpecDetail);
            })
            .catch((cause: unknown) => {
                if (alive) setError(cause instanceof Error ? cause.message : String(cause));
            });
        return () => {
            alive = false;
        };
    }, [selected]);

    if (loading) {
        return <div className="p-6 text-sm text-muted-foreground">正在读流程定义…</div>;
    }
    if (error !== '') {
        return <div className="p-6 text-sm text-destructive">{error}</div>;
    }

    return (
        <div className="flex h-full min-h-0">
            {/* 左：spec 列表 */}
            <aside className="flex w-64 shrink-0 flex-col border-r border-border">
                <div className="border-b border-border px-3 py-2 text-xs font-medium text-muted-foreground">
                    工作流定义（{rows.length}）
                </div>
                <ScrollArea className="min-h-0 flex-1">
                    <ul className="p-1">
                        {rows.map((row) => (
                            <li key={row.id}>
                                <button
                                    type="button"
                                    className={`flex w-full flex-col items-start gap-0.5 rounded px-2 py-1.5 text-left text-xs hover:bg-accent ${
                                        row.id === selected ? 'bg-accent' : ''
                                    }`}
                                    onClick={() => {
                                        window.history.pushState({}, '', `/spec/${row.id}`);
                                        window.dispatchEvent(new PopStateEvent('popstate'));
                                    }}
                                >
                                    <span className="flex w-full items-center gap-1.5">
                                        <span className="truncate font-medium">{row.name}</span>
                                        {row.builtin && (
                                            <Badge variant="secondary" className="h-4 shrink-0 px-1">
                                                内置
                                            </Badge>
                                        )}
                                    </span>
                                    <span className="text-muted-foreground">
                                        {row.id}
                                        {row.version > 0 ? ` · v${row.version}` : ''}
                                        {row.stageCount >= 0 ? ` · ${row.stageCount} 段` : ''}
                                    </span>
                                </button>
                            </li>
                        ))}
                    </ul>
                </ScrollArea>
            </aside>

            {/* 右：这一份的两种形式 */}
            <section className="flex min-w-0 flex-1 flex-col">
                {detail === null ? (
                    <div className="p-6 text-sm text-muted-foreground">选一份定义看内容。</div>
                ) : (
                    <>
                        <header className="flex items-center gap-2 border-b border-border px-4 py-2">
                            <span className="truncate text-sm font-medium">{detail.name}</span>
                            <span className="text-xs text-muted-foreground">{detail.id}</span>
                            {detail.builtin ? (
                                <Badge variant="secondary" className="h-5 px-1.5">
                                    内置
                                </Badge>
                            ) : (
                                <Badge className="h-5 px-1.5">v{detail.version}</Badge>
                            )}
                            <span className="ml-auto text-xs text-muted-foreground">{detail.stages.length} 段</span>
                        </header>

                        <Tabs defaultValue="visual" className="flex min-h-0 flex-1 flex-col">
                            <div className="px-4 pt-3">
                                <TabsList>
                                    <TabsTrigger value="visual">可视化</TabsTrigger>
                                    <TabsTrigger value="source">源码</TabsTrigger>
                                </TabsList>
                            </div>

                            {/* 可视化：阶段序列 */}
                            <TabsContent value="visual" className="min-h-0 flex-1 overflow-auto px-4 py-3">
                                <ol className="flex flex-col gap-2">
                                    {detail.stages.map((stage, index) => (
                                        <li
                                            key={stage.id}
                                            className="rounded-md border border-border bg-card px-3 py-2"
                                        >
                                            <div className="flex items-center gap-2">
                                                <span className="text-xs tabular-nums text-muted-foreground">
                                                    {index + 1}
                                                </span>
                                                <span className="text-sm font-medium">{stage.name}</span>
                                                <span className="text-xs text-muted-foreground">{stage.id}</span>
                                                {/*
                                                 * 语义与 run 页**同一份派生**（`stageSemantics`）：
                                                 * 这里原先各写了一张 ACTOR_TEXT / ADVANCE_TEXT 表，
                                                 * 字段一改名（actor → executor）就静默读到 undefined，
                                                 * 界面上只剩两个空 badge。
                                                 */}
                                                <Badge variant="outline" className="h-5 px-1.5">
                                                    {stageSemantics(stage.executor).who}
                                                </Badge>
                                                <Badge variant="outline" className="h-5 px-1.5">
                                                    {stageSemantics(stage.executor).advanceText}
                                                </Badge>
                                            </div>
                                            {stage.executor.type === 'bot' &&
                                                stage.executor.data.instruction !== '' && (
                                                    <p className="mt-1 whitespace-pre-wrap text-xs text-muted-foreground">
                                                        {stage.executor.data.instruction}
                                                    </p>
                                                )}
                                        </li>
                                    ))}
                                </ol>
                                <Separator className="my-3" />
                                {/* 用 <strong> 而不是正文里的 `**`：这一行不是 markdown 渲染区，
                                    写星号会原样露出来（截图验过）。 */}
                                <p className="text-xs text-muted-foreground">
                                    这是<strong className="font-medium text-foreground">定义</strong>
                                    。改它不影响任何已在跑的工作流 —— 要让某条运行用上新定义，得把它「推送」过去。
                                </p>
                            </TabsContent>

                            {/* 源码：yaml */}
                            <TabsContent value="source" className="min-h-0 flex-1 overflow-auto px-4 py-3">
                                <pre className="whitespace-pre-wrap rounded-md border border-border bg-muted/40 p-3 font-mono text-xs">
                                    {toYaml(detail)}
                                </pre>
                            </TabsContent>
                        </Tabs>
                    </>
                )}
            </section>
        </div>
    );
}

/** 页面上那颗「工作流定义」入口按钮要用的地址（侧栏 / 工具页共用） */
export { SPEC_PAGE } from './spec';
