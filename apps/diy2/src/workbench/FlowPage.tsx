// FlowPage.tsx —— 新版工作流页（2026-12-04 第三轮简化后的形态）。
//
// 一个 run = 一个任务单元 + 模板定义的阶段序列。页面三块：
//   · 顶部：阶段进度条（点段看阶段）+ 当前阶段可做的动作（下一步 / 打回 / 取消 / 导出）
//   · 左侧：需求文档（markdown 文本，失焦保存）+ 验收项清单（bot 完成 / 人验收两个勾 + 备注）
//   · 右侧：这个 run 的房间（复用会话面）
//
// 为什么文档用 textarea 而不是富文本编辑器：第一版先把事实跑通 —— 编辑体验可以后换，
// 但「正文是一份文本、验收项是一列清单」这个结构是这一轮定的（用户 2026-12-04）。

import { Bot as BotIcon, Flag, User } from 'lucide-react';
import * as React from 'react';

import {
    ComposerBarForRoom,
    Markdown,
    ShadcnSurface,
    diy2,
    useAddress,
    useBotRows,
} from '@diy-agent/entity-chat';
import { executorChipOf, executorLabelOf, type StageExecutor } from './executor';
import { flowStatusText } from './flowStatus';
import { relativeTimeText, stageNowText, stageSemantics } from './flowStageText';
import { specSyncView } from './flowSync';
import { WorkflowBotsRoster } from './WorkflowBotsRoster';
import {
    Button,
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuTrigger,
    Dialog,
    DialogContent,
    DialogDescription,
    DialogHeader,
    DialogTitle,
    Input,
    Switch,
    ToggleGroup,
    ToggleGroupItem,
} from '@diy-agent/ui-shadcn';

interface Stage {
    id: string;
    name: string;
    /** 谁执行这一段（`{ type, data }` 判别式联合；`actor` / `advance` 已于 2026-12-08 删除） */
    executor: StageExecutor;
    /** core 算好的阶段状态：UI 只渲染，不自己推 */
    state: 'done' | 'current' | 'pending' | 'rejected';
    latestStatus?: string;
}

interface AcceptanceItem {
    id: string;
    text: string;
    botDone: boolean;
    humanDone: boolean;
    note: string;
}

interface Snapshot {
    runId: string;
    taskId: string;
    title: string;
    /** 这条 run 用的 spec id（可编辑的流程定义） */
    specId: string;
    /**
     * 快照来自第几版；0 = 不知道（2026-12-06 u168）。
     * 0 的两种来源：迁移 057 之前起的 run、从内置模版起步但还没落盘的场景。
     */
    specVersion: number;
    /** 定义的最新版本（磁盘上），用来判断「有没有新版可同步」；0 = 读不到 */
    latestSpecVersion?: number;
    stages: Stage[];
    currentStage: string | null;
    // 2026-12-06 u34：`failed` 是独立状态。这里手写了字面量而不是 import FlowRunStatus，
    // 结果加状态时编译不报错、只是界面上那一档永远走不到（这次就是这样发现的）。
    // 先用 `satisfies` 式的显式清单锁住，加状态时这里必须一起改。
    status: 'queued' | 'running' | 'pending' | 'completed' | 'failed' | 'cancelled';
    reason?: 'not_started' | 'human_stage' | 'manual' | 'no_report' | 'failed' | 'interrupted' | 'stopped' | null;
    gear?: 'auto' | 'manual';
    doc: string;
    acceptance: AcceptanceItem[];
    roomId: string | null;
    /**
     * 这个 run 的唯一执行者（`flow.status` 的 `botId`；2026-12-11 一房一 bot）。
     *
     * 以前是「阶段 id → bot id」的映射 —— 阶段各建一个 bot 的时代。现在阶段只是同一个
     * bot 的不同提示词，名册也就只剩一行。
     */
    botId: string;
    backTargets: Stage[];
    actions: string[];
    running: boolean;
    stuck?: { kind: 'running' | 'no-report' | 'failed' | 'waiting-human'; since: number; text: string };
    /**
     * 当前这一步的心跳（##46 a3）：最后一次活动是什么、多久前。
     *
     * 服务端给的（`flow.status` 的投影），**不在这里自己算** ——
     * 前后端各算一次「多久前」必然走散（时钟不齐 + 轮询延迟）。
     */
    activity?: { at: number; sourceText: string; detail?: string; idleMs: number; stale: boolean };
    round: number;
    stepRuns: { id: string; stage: string; status: string; createdAt: number; finishedAt: number | null }[];
    latestStep?: {
        id: string;
        stage: string;
        status: string;
        createdAt: number;
        updatedAt: number;
        finishedAt: number | null;
        output?: { value?: { verdict?: string; reason?: string } };
    } | null;
}

// 状态词与原因文案共用一份（`flowStatus.ts`）：任务页卡片与本页各写过一份，漂过一次
// —— 卡片那侧还写着 `waiting / blocked / paused`，那是旧模型的残留。

/**
 * 阶段的**执行人头像**（2026-12-08 用户第 3 条：「flow 节点根据不同的节点处理执行人给予
 * 不同的头像图标，方便识别」）。
 *
 * 为什么是图标而不是文字标签：阶段条是横向的一排 chip，写「bot」/「人」/「动作」三个字
 * 每段多 2 个字宽，六段就吃掉 200px，而这三个词**一辈子不变**（它们是 spec 的结构，不是状态）——
 * 变化的只有「现在卡在哪一段」。图标占 14px，且形状能一眼扫过去（同 DESIGN §6.5 的读法：
 * 种类靠形状，颜色只留给「要人管」）。
 *
 * 颜色只用来区分「谁干活」，不上状态色：
 *   · bot —— 本色（`text-muted-foreground`），它是常态；
 *   · 人 —— `text-sky-400`（「等你」是 sky，与待答卡同一个语义）；
 *   · 动作 —— `text-muted-foreground/70`（自动化脚本，视觉上最轻）。
 */
/*
 * 头像按 `executor.type` 分（`actor` 已于 2026-12-08 删除）：bot / human / end。
 * 原来的 `action` 并入 human，`end` 是新的一档（虚拟终态节点，不建 bot）。
 */
const EXECUTOR_GLYPH: Record<StageExecutor['type'], { Icon: typeof BotIcon; ink: string; label: string }> = {
    bot: { Icon: BotIcon, ink: 'text-muted-foreground', label: 'bot 执行' },
    human: { Icon: User, ink: 'text-sky-400', label: '人执行' },
    end: { Icon: Flag, ink: 'text-muted-foreground/70', label: '终点' },
};

function ActorGlyph({ type, className }: { type: StageExecutor['type']; className?: string }): React.JSX.Element {
    const { Icon, ink, label } = EXECUTOR_GLYPH[type];
    return (
        <span
            className={`inline-flex shrink-0 items-center ${ink} ${className ?? ''}`}
            title={label}
            aria-label={label}
        >
            <Icon className="size-3" strokeWidth={2.4} />
        </span>
    );
}

export function FlowPage(): React.JSX.Element {
    const address = useAddress();
    const runId = address.id;
    const [snap, setSnap] = React.useState<Snapshot | null>(null);
    const [error, setError] = React.useState('');
    const [busy, setBusy] = React.useState(false);
    const [doc, setDoc] = React.useState('');
    const [docDirty, setDocDirty] = React.useState(false);
    /** 需求默认预览，点一下才进编辑（用户 2026-12-05） */
    const [docEditing, setDocEditing] = React.useState(false);
    /** 验收项：inline 表单，不再 window.prompt */
    const [adding, setAdding] = React.useState(false);
    const [draftItem, setDraftItem] = React.useState('');
    /** 源码（yaml）：直接看这次运行的完整配置 */
    const [sourceOpen, setSourceOpen] = React.useState(false);
    /** 左栏（需求 / 验收 / 记录）宽度百分比：中间那条可以拖（用户 2026-12-05） */
    const [leftPct, setLeftPct] = React.useState(42);
    const [backOpen, setBackOpen] = React.useState(false);
    const [backReason, setBackReason] = React.useState('');
    const [backTarget, setBackTarget] = React.useState('');

    /**
     * 拉一次快照。
     *
     * **act 之后要立刻调它**（2026-12-05 用户：「干预和自动为啥这么慢」）——
     * 之前只有 3 秒轮询，点完开关要等下一跳才看到变化，感觉像「等了半天」。
     * 服务端 setGear 本身是同步改字段 + 副作用 fire-and-forget，不慢。
     */
    const pull = React.useCallback((): void => {
        if (runId === '') return;
        void diy2.flow
            .status(runId)
            .then((result) => {
                const next = result as Snapshot | null;
                if (next === null) {
                    setError('这次运行不存在');
                    return;
                }
                setSnap(next);
                setError('');
                setDoc((prev) => (docDirty ? prev : next.doc));
            })
            .catch((reason: unknown) => setError(reason instanceof Error ? reason.message : String(reason)));
    }, [runId, docDirty]);

    // 轮询（3s）：这一代没有事件流，状态由 flow.status 一次给全
    React.useEffect(() => {
        if (runId === '') return;
        pull();
        const timer = setInterval(pull, 3000);
        return () => clearInterval(timer);
    }, [pull]);

    const act = (run: () => Promise<unknown>): void => {
        setBusy(true);
        void run()
            .catch((reason: unknown) => setError(reason instanceof Error ? reason.message : String(reason)))
            .finally(() => {
                setBusy(false);
                pull(); // ← 动作一返回就刷新，不等 3 秒
            });
    };

    if (error !== '' && snap === null) {
        return <div className="flex flex-1 items-center justify-center text-sm text-muted-foreground">{error}</div>;
    }
    if (snap === null) {
        return <div className="flex flex-1 items-center justify-center text-sm text-muted-foreground">读取运行…</div>;
    }

    const current = snap.stages.find((stage) => stage.id === snap.currentStage) ?? null;
    /**
     * 同步按钮该不该出（2026-12-06 u167）。判据抽在 `flowSync.ts` —— 那里有三条边角
     * （版本未知 / 读不到最新版 / run 已结束），写成纯函数才有用例钉住。
     */
    const sync = specSyncView({
        specVersion: snap.specVersion,
        ...(snap.latestSpecVersion === undefined ? {} : { latestSpecVersion: snap.latestSpecVersion }),
        status: snap.status,
    });
    /** 终态（完成 / 取消）之后整个 run 只读：不能再改需求、勾验收、加条目（用户 2026-12-05） */
    const terminal = snap.status === 'completed' || snap.status === 'cancelled';
    const stageIndex = snap.stages.findIndex((stage) => stage.id === snap.currentStage);
    const finished = new Set(snap.stepRuns.filter((step) => step.status === 'passed').map((step) => step.stage));
    // 当前阶段之前、且模板里有的，都算「已走过」
    // 已完成 = 全部阶段都算走过（否则 verify 这种没执行记录的阶段会显示成灰的）
    const doneStages = new Set(
        snap.status === 'completed'
            ? snap.stages.map((stage) => stage.id)
            : snap.stages.slice(0, Math.max(0, stageIndex)).map((stage) => stage.id),
    );
    for (const id of finished) doneStages.add(id);

    const saveDoc = (): void => {
        act(async () => {
            await diy2.flow.setDoc(runId, doc);
            setDocDirty(false);
        });
    };

    return (
        <div className="wb-chat relative flex h-full flex-col">
            {/* 终态印章：盖在整页上（pointer-events-none，不挡操作）。
                run 与 workitem 合并成一个实体，但界面上仍要能一眼看出「整个 run 结束了」——
                左栏状态区只说明「当前工作项」，盖不住整体。 */}
            {(snap.status === 'completed' || snap.status === 'cancelled') && (
                <div className="pointer-events-none absolute inset-0 z-20 flex items-start justify-end overflow-hidden">
                    <div
                        className={`mt-24 mr-6 -rotate-12 select-none rounded-xl border-4 px-6 py-2 text-3xl font-bold tracking-widest opacity-25 ${
                            snap.status === 'completed'
                                ? 'border-emerald-500 text-emerald-500'
                                : 'border-destructive text-destructive'
                        }`}
                    >
                        {/*
                         * 用同一个函数：以前这里写的是「不是 completed 就「已取消」」——
                         * 于是 cancelled / 其它任何终止态都叫「已取消」，而列表卡片说的是它自己的话。
                         * 水印只在水印这个尺度上写字，但**词得是同一个词**。
                         */}
                        {flowStatusText(snap.status, snap.reason)}
                    </div>
                </div>
            )}
            {/*
             * 定义那一行（2026-12-06 u168）：这条 run 用的是哪份 spec、第几版，能点进定义看，
             * 有新版本时给一个「同步」按钮（用户裁 manual：默认快照，要换得自己点）。
             */}
            <div className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-1.5 text-xs text-muted-foreground">
                <span>定义</span>
                <a
                    href={`/spec/${snap.specId}`}
                    className="rounded px-1 font-medium text-foreground underline-offset-2 hover:underline"
                    title="打开这份流程定义（可视化 + 源码）"
                >
                    {snap.specId}
                </a>
                <span className="tabular-nums">
                    {snap.specVersion === 0 ? '版本 —' : `v${String(snap.specVersion)}`}
                </span>
                {sync.kind === 'newer' && (
                    <>
                        <span className="text-amber-500">最新 v{String(sync.latest)}</span>
                        <Button
                            size="sm"
                            variant="outline"
                            className="h-6 px-2 text-xs"
                            disabled={busy}
                            title="把这份 run 的快照换成最新版定义；当前阶段若在新版里已移除，会退回上一个阶段重跑"
                            onClick={() => {
                                /*
                                 * 推送失败要**说清为什么**（2026-12-06 u167）：服务端会拒
                                 * 「已结束的 run」和「不存在的 spec」，返回 `{ok:false, reason}`
                                 * 而不是抛错 —— 早先这里直接把返回值丢掉，界面表现是「点了没反应」。
                                 */
                                act(async () => {
                                    const result = (await diy2.flow.specPush(runId, snap.specId)) as {
                                        ok?: boolean;
                                        reason?: string;
                                    } | null;
                                    if (result !== null && result.ok === false) {
                                        setError(result.reason ?? '同步失败');
                                    } else {
                                        setError('');
                                    }
                                });
                            }}
                        >
                            同步到最新版
                        </Button>
                    </>
                )}
                {sync.kind === 'unknown' && (
                    // 版本未知（迁移前起的 run）：不给按钮，因为说不清「同步到哪里」会误导
                    <span className="text-muted-foreground/70">（这条 run 起得早，没记版本）</span>
                )}
            </div>
            {/* 阶段条：**同一时刻只有一个「当前」**；走过的打勾、弱化 */}
            <div className="flex flex-wrap items-center gap-1.5 border-b border-border bg-muted/20 px-3 py-2">
                {snap.stages.map((stage, index) => {
                    const now = stage.state === 'current';
                    const done = stage.state === 'done';
                    const isEnd = index === snap.stages.length - 1;
                    // 「结束」是终态展示位，不参与推进
                    if (isEnd && !now) {
                        return (
                            <React.Fragment key={stage.id}>
                                {/* 终态展示位：形状照旧是「结束」那一段的执行人（所以头像照画），
                                    颜色只说「走完了没有」—— 完成绿点、其它灰点挂在这个头像上。 */}
                                <span className="flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs text-muted-foreground/60">
                                    <ActorGlyph type={stage.executor.type} />
                                    <span
                                        className={`size-1.5 rounded-full ${
                                            snap.status === 'completed' ? 'bg-emerald-400' : 'bg-muted-foreground/30'
                                        }`}
                                    />
                                    {stage.name}
                                </span>
                            </React.Fragment>
                        );
                    }
                    return (
                        <React.Fragment key={stage.id}>
                            <span
                                // 语义从 executor 派生（`flowStageText`）：写死「评审等人」
                                // 会在 spec 换回 bot 时骗人 —— 那正是 a4 要治的误解
                                title={`${stage.id} · ${stageSemantics(stage.executor).sentence}`}
                                className={`flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs ${
                                    now
                                        ? 'border-sky-500/60 bg-sky-500/15 font-medium text-foreground'
                                        : done
                                          ? 'border-transparent text-muted-foreground'
                                          : 'border-transparent text-muted-foreground/50'
                                }`}
                            >
                                {/* 执行人头像（谁是这一步的干活人）+ 状态点（这一步现在怎么样）。
                                    两件事分两个形状说：以前只有一个彩色圆点，于是「这一段等人」
                                    和「这一段是自动化」共用同一种点，读不出区别。 */}
                                <ActorGlyph type={stage.executor.type} />
                                <span
                                    className={`size-1.5 rounded-full ${
                                        now
                                            ? snap.status === 'failed' || snap.reason === 'failed'
                                                ? 'bg-amber-400'
                                                : snap.reason === 'manual'
                                                  ? 'bg-muted-foreground'
                                                  : 'bg-sky-400'
                                            : done
                                              ? 'bg-emerald-400'
                                              : 'bg-muted-foreground/30'
                                    }`}
                                />
                                {stage.name}
                                {done && <span className="text-emerald-400">✓</span>}
                            </span>
                            {index < snap.stages.length - 1 && <span className="text-xs text-border">→</span>}
                        </React.Fragment>
                    );
                })}

                <span className="ml-auto flex items-center gap-1.5 text-xs">
                    {/* 自动 / 干预：干预 = bot 干完不推进，人先看/先改/先讨论，之后切回自动或让它继续 */}
                    <label className="flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground">
                        <Switch
                            size="sm"
                            checked={snap.gear !== 'manual'}
                            disabled={busy}
                            onCheckedChange={(checked) =>
                                act(() => diy2.flow.setGear(runId, checked ? 'auto' : 'manual'))
                            }
                        />
                        <span>{snap.gear === 'manual' ? '干预中' : '自动'}</span>
                    </label>
                    {snap.actions.includes('cancel') && (
                        <Button
                            size="sm"
                            variant="ghost"
                            className="h-6 px-2 text-xs text-destructive"
                            disabled={busy}
                            onClick={() => act(() => diy2.flow.cancel(runId))}
                        >
                            取消
                        </Button>
                    )}
                </span>
            </div>

            <div className="flex min-h-0 flex-1">
                {/* 左：需求文档 + 验收项 */}
                <div
                    className="flex min-w-0 flex-col gap-2 overflow-y-auto p-3"
                    style={{ width: `${String(leftPct)}%` }}
                >
                    {/* 工作项状态区：当前状态 + 为什么停 + 出错时的恢复动作（用户 2026-12-05） */}
                    <div
                        className={`rounded-xl border p-2.5 text-xs ${
                            snap.status === 'cancelled'
                                ? 'border-destructive/40 bg-destructive/5'
                                : snap.status === 'completed'
                                  ? 'border-emerald-500/40 bg-emerald-500/5'
                                  : snap.status === 'failed' || snap.reason === 'failed'
                                    ? 'border-amber-500/40 bg-amber-500/5'
                                    : 'border-border bg-muted/30'
                        }`}
                    >
                        {/* 一行说清：状态（pending 用原因代替「搁置」）· 位置 · 停了多久。
                            stuck 的文字不再单独一行 —— 它和 reason 是同一件事（2026-12-05 用户指出重复）。 */}
                        <div className="flex items-center gap-2">
                            <span className="font-medium text-foreground">
                                {flowStatusText(snap.status, snap.reason)}
                            </span>
                            {/* 阶段名与「第几段」不再写：顶部阶段条已经在说同一件事（2026-12-05 用户指出重复） */}
                            {snap.stuck !== undefined && snap.status !== 'completed' && snap.status !== 'cancelled' && (
                                <span className="ml-auto tabular-nums text-muted-foreground">
                                    {String(Math.max(0, Math.round((Date.now() - snap.stuck.since) / 1000)))}s
                                </span>
                            )}
                        </div>
                        {/*
                         * 这一步在等什么（a4）：**「谁在做、要不要等你」两句话**。
                         *
                         * 用户 2026-12-07 报的误解是「review / verify 看不出是人还是 bot，
                         * 像 bug」—— 而 spec 真的把这两个阶段的 actor 换过。所以这句话只能
                         * 从 actor + advance 派生（`flowStageText.ts`），不能写死成「评审等人」。
                         */}
                        {current !== null && (
                            <div className="mt-1 text-xs leading-relaxed text-muted-foreground">
                                {stageNowText({
                                    name: current.name,
                                    executor: current.executor,
                                    ...(snap.latestStep === null || snap.latestStep === undefined
                                        ? {}
                                        : { latestStatus: snap.latestStep.status }),
                                    status: snap.status,
                                })}
                            </div>
                        )}
                        {/*
                         * 心跳（a3）：最后活动 + 多久没进展。
                         *
                         * 以前这里只有一个「在跑」—— 「跑了 40 分钟」与「卡死 40 分钟」在界面上
                         * 长得一模一样（用户原话：「跑着的看不出在跑、停住的收不了口」）。
                         * 数字由服务端算（`snap.activity.idleMs`），免得前后端两个时钟各说一套。
                         */}
                        {snap.activity !== undefined && (
                            <div
                                className={`mt-1 flex flex-wrap items-center gap-1.5 text-xs ${
                                    snap.activity.stale ? 'text-amber-500' : 'text-muted-foreground'
                                }`}
                            >
                                <span className="tabular-nums">上次活动 {relativeTimeText(snap.activity.idleMs)}前</span>
                                <span className="text-border">·</span>
                                <span>
                                    {snap.activity.sourceText}
                                    {snap.activity.detail === undefined ? '' : `（${snap.activity.detail}）`}
                                </span>
                                {snap.activity.stale && <span className="font-medium">· 超过卡住窗口，看门狗会收口</span>}
                            </div>
                        )}
                        {/* 失败原因：判死 / bot 交的结论都写在这里，不用去猜 */}
                        {snap.latestStep?.output?.value?.reason !== undefined && (
                            <div className="mt-1 rounded-md bg-background/60 px-2 py-1 text-xs leading-relaxed text-muted-foreground">
                                <span className="text-foreground">原因：</span>
                                {snap.latestStep.output.value.reason}
                            </div>
                        )}
                        {(snap.actions.includes('retry') ||
                            snap.actions.includes('pause') ||
                            snap.actions.includes('back')) && (
                            <div className="mt-2 flex flex-wrap gap-1.5">
                                {/* u34：失败成独立状态后，这个动作就是业界说的「重试」；
                                    「激活这一步」是旧说法（那时失败藏在 pending 里，看着像没启动）。 */}
                                {snap.actions.includes('retry') && (
                                    <Button
                                        size="sm"
                                        className="h-7 px-2.5 text-xs"
                                        disabled={busy}
                                        onClick={() => act(() => diy2.flow.retry(runId))}
                                    >
                                        重试
                                    </Button>
                                )}
                                {snap.actions.includes('pause') && (
                                    <Button
                                        size="sm"
                                        variant="outline"
                                        className="h-7 px-2.5 text-xs"
                                        disabled={busy}
                                        onClick={() => act(() => diy2.flow.pause(runId))}
                                    >
                                        停一下
                                    </Button>
                                )}
                                {snap.actions.includes('back') && (
                                    <Button
                                        size="sm"
                                        variant="outline"
                                        className="h-7 px-2.5 text-xs"
                                        disabled={busy}
                                        onClick={() => {
                                            setBackTarget(snap.backTargets[snap.backTargets.length - 1]?.id ?? '');
                                            setBackOpen(true);
                                        }}
                                    >
                                        打回
                                    </Button>
                                )}
                            </div>
                        )}
                    </div>
                    <div className="rounded-xl border border-border/60 bg-muted/30 p-2">
                        <div className="flex items-center gap-2 px-1 pb-1 text-xs text-muted-foreground">
                            <span className="text-foreground">需求</span>
                            <span className="ml-auto flex gap-1">
                                {docDirty && (
                                    <Button size="sm" className="h-6 px-2 text-xs" onClick={saveDoc} disabled={busy}>
                                        保存
                                    </Button>
                                )}
                                {/* 低频动作收进「⋯」：导出 md 不该常驻在标题栏 */}
                                <DropdownMenu>
                                    <DropdownMenuTrigger
                                        render={
                                            <Button size="sm" variant="ghost" className="h-6 w-6 p-0 text-xs">
                                                ⋯
                                            </Button>
                                        }
                                    />
                                    <DropdownMenuContent align="end">
                                        <DropdownMenuItem onClick={() => setSourceOpen(true)}>
                                            查看源码（yaml）
                                        </DropdownMenuItem>
                                        <DropdownMenuItem
                                            onClick={() => {
                                                act(async () => {
                                                    const result = (await diy2.flow.exportDoc(runId)) as {
                                                        markdown?: string;
                                                    };
                                                    const blob = new Blob([result.markdown ?? ''], {
                                                        type: 'text/markdown',
                                                    });
                                                    const url = URL.createObjectURL(blob);
                                                    const link = document.createElement('a');
                                                    link.href = url;
                                                    link.download = `${snap.title}.md`;
                                                    link.click();
                                                    URL.revokeObjectURL(url);
                                                });
                                            }}
                                        >
                                            导出 md
                                        </DropdownMenuItem>
                                    </DropdownMenuContent>
                                </DropdownMenu>
                            </span>
                        </div>
                        {docEditing && !terminal ? (
                            <textarea
                                autoFocus
                                value={doc}
                                onChange={(event) => {
                                    setDoc(event.target.value);
                                    setDocDirty(true);
                                }}
                                onBlur={() => {
                                    setDocEditing(false);
                                    if (docDirty) saveDoc();
                                }}
                                placeholder="写下这次要做什么、边界在哪…（bot 也会读它）"
                                className="min-h-40 w-full resize-y rounded-lg border border-border/60 bg-card p-2 text-xs text-foreground outline-none focus:border-sky-500/50"
                            />
                        ) : (
                            /*
                             * **预览态渲染 md**（2026-12-08 用户第 4 条：「需求是 md 格式的 UI」）。
                             *
                             * 以前这里把正文原样当纯文本吐出来（`whitespace-pre-wrap`）：需求是
                             * markdown 写的（列表 / 表格 / 行内 code 全在里面），于是用户看到的是
                             * 一堆 `1.` `**` `|`；而 bot 交回来的执行记录在对话里是被渲染过的 ——
                             * 同一份正文两处两种样子。
                             *
                             * 编辑态仍是 textarea（改的是**文本**，不是富文本）：
                             * 渲染是只读视图，点它就进编辑。
                             *
                             * 链接不抢点击：md 里的 `<a>` 点下去要能打开，不能顺手把人拽进编辑态
                             * （`onClick` 里判 `closest('a')`）。
                             */
                            <div
                                role="button"
                                tabIndex={terminal ? -1 : 0}
                                aria-label="编辑需求"
                                onClick={(event) => {
                                    if (terminal) return;
                                    if ((event.target as HTMLElement).closest('a') !== null) return;
                                    setDocEditing(true);
                                }}
                                onKeyDown={(event) => {
                                    if (terminal) return;
                                    if (event.key === 'Enter' || event.key === ' ') {
                                        event.preventDefault();
                                        setDocEditing(true);
                                    }
                                }}
                                className={`min-h-24 w-full cursor-text rounded-lg border border-transparent px-2 py-1.5 text-left text-xs hover:border-border/60 hover:bg-card ${
                                    terminal ? 'cursor-default' : ''
                                }`}
                            >
                                {doc.trim() === '' ? (
                                    <span className="text-muted-foreground">
                                        写下这次要做什么、边界在哪…（点击编辑）
                                    </span>
                                ) : (
                                    <Markdown text={doc} />
                                )}
                            </div>
                        )}
                    </div>

                    {/* 执行记录：历史数据，默认折叠（用户 2026-12-05） */}
                    <details className="rounded-xl border border-border/60 bg-muted/30 p-2">
                        <summary className="cursor-pointer px-1 text-xs text-muted-foreground select-none">
                            执行记录 · {snap.stepRuns.length} 条
                        </summary>
                        <div className="mt-1.5 flex flex-col gap-1">
                            {snap.stepRuns.length === 0 && (
                                <div className="px-1 text-xs text-muted-foreground">还没有执行记录</div>
                            )}
                            {[...snap.stepRuns].reverse().map((step) => {
                                // 执行记录也带执行人头像：一行一条「谁跑的这次」，扫一眼就知道
                                // 这条是人点的还是 bot 交的（与阶段条同一个形状、同一份映射）。
                                const stepStage = snap.stages.find((item) => item.id === step.stage);
                                return (
                                    <div
                                        key={step.id}
                                        className="flex items-center gap-2 rounded-md bg-card px-2 py-1 text-xs"
                                    >
                                        {stepStage !== undefined && <ActorGlyph type={stepStage.executor.type} />}
                                        <span className="text-muted-foreground">{stepStage?.name ?? step.stage}</span>
                                        <span
                                            className={
                                                step.status === 'passed'
                                                    ? 'text-emerald-500'
                                                    : step.status === 'failed'
                                                      ? 'text-amber-500'
                                                      : step.status === 'rejected'
                                                        ? 'text-destructive'
                                                        : 'text-muted-foreground'
                                            }
                                        >
                                            {step.status}
                                        </span>
                                        <span className="ml-auto tabular-nums text-muted-foreground/70">
                                            {new Date(step.createdAt).toLocaleString('zh-CN', { hour12: false })}
                                            {step.finishedAt !== null
                                                ? ` → ${new Date(step.finishedAt).toLocaleString('zh-CN', { hour12: false })}`
                                                : ''}
                                        </span>
                                    </div>
                                );
                            })}
                        </div>
                    </details>

                    <div className="rounded-xl border border-border/60 bg-muted/30 p-2">
                        <div className="flex items-center gap-2 px-1 pb-1 text-xs text-muted-foreground">
                            <span className="text-foreground">验收项</span>
                            <span className="tabular-nums">
                                bot {snap.acceptance.filter((item) => item.botDone).length}/{snap.acceptance.length} ·
                                人 {snap.acceptance.filter((item) => item.humanDone).length}/{snap.acceptance.length}
                            </span>
                            <Button
                                size="sm"
                                variant="ghost"
                                className="ml-auto h-6 px-2 text-xs"
                                disabled={busy || terminal}
                                onClick={() => setAdding(true)}
                            >
                                + 加一条
                            </Button>
                        </div>
                        {adding && (
                            <div className="mb-1.5 flex items-center gap-1.5">
                                <Input
                                    autoFocus
                                    value={draftItem}
                                    placeholder="怎么算做完？"
                                    onChange={(event) => setDraftItem(event.target.value)}
                                    onKeyDown={(event) => {
                                        if (event.key === 'Enter' && draftItem.trim() !== '') {
                                            act(() => diy2.flow.addAcceptance(runId, draftItem.trim()));
                                            setDraftItem('');
                                            setAdding(false);
                                        }
                                        if (event.key === 'Escape') {
                                            setAdding(false);
                                            setDraftItem('');
                                        }
                                    }}
                                    className="h-7 text-xs"
                                />
                                <Button
                                    size="sm"
                                    className="h-7 px-2 text-xs"
                                    disabled={busy || draftItem.trim() === ''}
                                    onClick={() => {
                                        act(() => diy2.flow.addAcceptance(runId, draftItem.trim()));
                                        setDraftItem('');
                                        setAdding(false);
                                    }}
                                >
                                    加
                                </Button>
                            </div>
                        )}
                        <div className="flex flex-col gap-1.5">
                            {snap.acceptance.length === 0 && (
                                <div className="px-1 py-2 text-xs text-muted-foreground">还没有验收项</div>
                            )}
                            {snap.acceptance.map((item) => (
                                <div
                                    key={item.id}
                                    className="rounded-lg border border-border/60 bg-card px-2 py-1.5 text-xs shadow-xs"
                                >
                                    <div className="flex items-start gap-2">
                                        <span className="min-w-0 flex-1 text-sm">{item.text}</span>
                                        <button
                                            type="button"
                                            onClick={() => {
                                                act(() => diy2.flow.toggleAcceptance(runId, item.id, 'botDone'));
                                            }}
                                            className={`shrink-0 rounded-full border px-2 py-0.5 text-xs ${
                                                item.botDone
                                                    ? 'border-sky-500/40 text-sky-400'
                                                    : 'border-border text-muted-foreground'
                                            }`}
                                        >
                                            bot ✓
                                        </button>
                                        <button
                                            type="button"
                                            onClick={() => {
                                                act(() => diy2.flow.toggleAcceptance(runId, item.id, 'humanDone'));
                                            }}
                                            className={`shrink-0 rounded-full border px-2 py-0.5 text-xs ${
                                                item.humanDone
                                                    ? 'border-emerald-500/40 text-emerald-400'
                                                    : 'border-border text-muted-foreground'
                                            }`}
                                        >
                                            人 ✓
                                        </button>
                                    </div>
                                    {item.note !== '' && (
                                        <div className="mt-1 border-t border-border/50 pt-1 text-xs text-muted-foreground">
                                            备注：{item.note}
                                        </div>
                                    )}
                                </div>
                            ))}
                        </div>
                    </div>

                    {error !== '' && <div className="text-xs text-destructive">{error}</div>}
                </div>

                {/* 右：这个 run 的房间 */}
                {/* 可拖的分隔条：pointer 拖拽，双击复位 */}
                <div
                    role="separator"
                    aria-orientation="vertical"
                    className="w-1 shrink-0 cursor-col-resize bg-border/60 transition-colors hover:bg-primary/40"
                    onDoubleClick={() => setLeftPct(42)}
                    onPointerDown={(event) => {
                        event.currentTarget.setPointerCapture(event.pointerId);
                        const startX = event.clientX;
                        const startPct = leftPct;
                        const parent = event.currentTarget.parentElement;
                        const total = parent === null ? 0 : parent.getBoundingClientRect().width;
                        const move = (moveEvent: PointerEvent): void => {
                            if (total === 0) return;
                            const delta = ((moveEvent.clientX - startX) / total) * 100;
                            setLeftPct(Math.min(70, Math.max(20, startPct + delta)));
                        };
                        const up = (): void => {
                            window.removeEventListener('pointermove', move);
                            window.removeEventListener('pointerup', up);
                        };
                        window.addEventListener('pointermove', move);
                        window.addEventListener('pointerup', up);
                    }}
                />
                <div className="flex min-w-0 flex-1 flex-col">
                    {/* 人参与的阶段：在聊天正上方给一张审批卡 —— 用户 2026-12-04：
                        「如果要人参与，应该提供 ask/审批工具到对话 view」 */}
                    {/*
                      审批卡只属于「人阶段」（actor=human/action）：那一步本来就等人做、等人确认。
                      bot 阶段跑完（passed）也会落进 waiting-human，但它的推进由挡位决定 ——
                      自动挡自己进下一阶段，手动挡等人切回自动挡。
                      2026-12-05 用户：「手动挡干预下，为啥还有通过和打回？岂不是和自动挡一样了」
                    */}
                    {snap.stuck?.kind === 'waiting-human' &&
                        current !== null &&
                        current.executor.type !== 'bot' &&
                        snap.gear !== 'manual' && (
                            <div className="m-2 rounded-lg border border-sky-500/40 bg-sky-500/5 p-2.5">
                                <div className="flex items-center gap-2 text-xs">
                                    <span className="font-medium text-foreground">「{current.name}」等你确认</span>
                                    <span className="text-muted-foreground">
                                        验收项 bot {snap.acceptance.filter((item) => item.botDone).length}/
                                        {snap.acceptance.length} · 人{' '}
                                        {snap.acceptance.filter((item) => item.humanDone).length}/
                                        {snap.acceptance.length}
                                    </span>
                                    <span className="ml-auto flex gap-1.5">
                                        <Button
                                            size="sm"
                                            className="h-6 px-2 text-xs"
                                            disabled={busy}
                                            onClick={() => act(() => diy2.flow.advance(runId))}
                                        >
                                            通过并继续
                                        </Button>
                                        {snap.backTargets.length > 0 && (
                                            <Button
                                                size="sm"
                                                variant="outline"
                                                className="h-6 px-2 text-xs text-amber-400"
                                                disabled={busy}
                                                onClick={() => {
                                                    setBackTarget(
                                                        snap.backTargets[snap.backTargets.length - 1]?.id ?? '',
                                                    );
                                                    setBackOpen(true);
                                                }}
                                            >
                                                打回
                                            </Button>
                                        )}
                                    </span>
                                </div>
                                <div className="mt-1 text-xs text-muted-foreground">
                                    左边可以逐条勾「人 ✓」；也可以直接在聊天里说清问题再打回。
                                </div>
                            </div>
                        )}
                    {snap.roomId !== null ? (
                        /* 底栏与其它聊天页同一份 chips（上下文 / 花费 / 模型 / 作业）：
                           run 的房间不是「选中的房间」，壳不会替它画，这里按 roomId 要一份
                           （2026-12-12 用户：「执行中的底栏显示不统一」）。 */
                        <ShadcnSurface
                            targetId={snap.roomId}
                            composerExtras={<ComposerBarForRoom roomId={snap.roomId} />}
                        />
                    ) : (
                        <div className="flex flex-1 items-center justify-center text-sm text-muted-foreground">
                            这次运行还没有房间
                        </div>
                    )}
                </div>
                {/*
                 * 右：bot 名册（2026-12-06 用户拍板 C）。
                 *
                 * 为什么在这里而不是输入框上方：七行表格要吃掉约 250px 纵向；名册是竖排一列，
                 * 每个席位还带自己的压缩键 —— 「压缩按钮在哪里」这个问题的答案在**那一行的右边**。
                 * 对话区被挤窄是选 C 时就知道的代价（1200 宽下聊天气泡还有 ~590px）。
                 */}
                {snap.roomId !== null && (
                    <WorkflowBotsRoster
                        roomId={snap.roomId}
                        stages={snap.stages.map((stage) => ({ id: stage.id, name: stage.name }))}
                        botId={snap.botId}
                        currentStage={snap.currentStage}
                    />
                )}
            </div>

            {/* 源码：这次运行的完整配置（yaml 文本，只读） */}
            <Dialog open={sourceOpen} onOpenChange={setSourceOpen}>
                <DialogContent className="max-w-2xl">
                    <DialogHeader>
                        <DialogTitle>工作流配置（yaml）</DialogTitle>
                        <DialogDescription>这次运行的快照 —— 改模板不影响已跑的 run</DialogDescription>
                    </DialogHeader>
                    <pre className="max-h-96 overflow-auto rounded-lg border border-border bg-muted/30 p-3 text-xs leading-relaxed">
                        {`# spec —— 模板：改它会影响所有实例（含已在跑的）
spec:
  template: ${snap.specId}
  version: ${snap.specVersion === 0 ? '未知' : `v${String(snap.specVersion)}`}
  stages:
${snap.stages
    .map((stage) => {
        const exec = stage.executor;
        const head = `    - id: ${stage.id}\n      name: ${stage.name}\n      executor:\n        type: ${exec.type}`;
        if (exec.type !== 'bot') return head;
        // 只有 bot 有 data：instruction（`use` 已废弃，2026-12-11 一房一 bot）
        return `${head}\n        data:\n          instruction: ${JSON.stringify(exec.data.instruction)}`;
    })
    .join('\n')}

# instance —— 这一次运行：需求、验收项、状态都是它的数据
instance:
  run: ${snap.runId}
  title: ${snap.title}
  autoAdvance: ${String(snap.gear !== 'manual')}
  status: ${snap.status}${snap.reason != null ? ` (${snap.reason})` : ''}
  current: ${snap.currentStage ?? '-'}
  requirement: |
${snap.doc
    .split('\n')
    .map((line) => `    ${line}`)
    .join('\n')}
  acceptance:
${snap.acceptance.map((item) => `    - id: ${item.id}\n      text: ${JSON.stringify(item.text)}\n      botDone: ${String(item.botDone)}\n      humanDone: ${String(item.humanDone)}`).join('\n') || '    []'}
`}
                    </pre>
                </DialogContent>
            </Dialog>

            {/* 打回浮层：只列之前阶段 */}
            {backOpen && (
                <div className="fixed inset-0 z-30 flex items-center justify-center bg-black/50">
                    <div className="w-96 rounded-xl border border-border bg-card p-3">
                        <div className="mb-2 text-sm font-medium">打回到哪个阶段？</div>
                        <ToggleGroup
                            className="mb-2"
                            value={backTarget === '' ? [] : [backTarget]}
                            onValueChange={(value) => setBackTarget(value[0] ?? '')}
                        >
                            {snap.backTargets.map((stage) => (
                                <ToggleGroupItem key={stage.id} value={stage.id}>
                                    {stage.name}
                                </ToggleGroupItem>
                            ))}
                        </ToggleGroup>
                        <textarea
                            value={backReason}
                            onChange={(event) => setBackReason(event.target.value)}
                            placeholder="原因（会记在阶段历史里，bot 会读到）"
                            className="mb-2 min-h-16 w-full resize-y rounded-lg border border-border/60 bg-background p-2 text-xs outline-none"
                        />
                        <div className="flex justify-end gap-2">
                            <Button
                                size="sm"
                                variant="ghost"
                                className="h-7 px-2 text-xs"
                                onClick={() => setBackOpen(false)}
                            >
                                取消
                            </Button>
                            <Button
                                size="sm"
                                className="h-7 px-2 text-xs"
                                disabled={busy || backTarget === ''}
                                onClick={() => {
                                    act(async () => {
                                        await diy2.flow.back(runId, backTarget, backReason.trim() || undefined);
                                        setBackOpen(false);
                                        setBackReason('');
                                    });
                                }}
                            >
                                确认打回
                            </Button>
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
}
