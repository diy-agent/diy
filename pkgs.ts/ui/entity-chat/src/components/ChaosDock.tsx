// ChaosDock —— **模拟测试面板**（原「故障注入」）（2026-12-19 用户：设置页太绕，做成悬浮按钮；
// 2026-12-21 起 prod 也渲染，不再按 `import.meta.env.DEV` 门控）。
//
// 交互（2026-12-19 用户要求）：
//   · 折叠态是右下角一颗按钮；点开是悬浮面板；**折叠按钮与标题栏都能拖动**（位置记 localStorage）；
//   · **吸附上下左右 = 只是把悬浮框贴到屏幕边上**：拖到边（松手时离边 ≤ SNAP_PX）就贴边 ——
//     它**还是同一块悬浮框**（保持宽高、浮在页面上，不撑满整边、不缩成图标、不弹吸附菜单）；
//   · **可改大小**：拖右下角（宽高都改），夹在视口内；
//   · 按当前页面 view 筛预设 + 分类过滤（模型请求 / 呈现策略 / 换段 / 未检出破坏）。
//
// 位置/尺寸在 `dev:chaos-dock-layout`（localStorage）里；resize 事件会被夹回视口。
//
// ⚠️ fixed 元素**不要再叠 `relative` 类**：Tailwind 里 `relative` 定义在 `fixed` 之后，会把它
// 变成 relative（面板掉进文档流、拖动坐标全错 —— 2026-12-19 用户报「无法拖拽」的根因）。
// fixed 本身已是绝对定位子元素（resize 把手）的包含块，不需要那个类。

import * as React from 'react';
import { X, Zap } from 'lucide-react';

import { Button, Input } from '@diy-agent/ui-shadcn';

import {
    chaosCategoriesOf,
    chaosCategoryLabelOf,
    chaosViewLabel,
    devChaos,
    filterChaosPresets,
    isLocalChaosLine,
    type ChaosLocalSource,
    type ChaosPreset,
    type ChaosState,
    type SimulateNoticeInput,
} from '../devChaos';

const LAYOUT_KEY = 'dev:chaos-dock-layout';
/** 旧版只存了拖动坐标的键（兼容读一次） */
const LEGACY_POS_KEY = 'dev:chaos-dock-pos';
/** 松手时离屏幕边 ≤ 这么多 px 就贴边 */
const SNAP_PX = 16;

interface Layout {
    /** 左上角视口坐标；null = 缺省锚点（右下角） */
    pos: { x: number; y: number } | null;
    size: { w: number; h: number };
}

const DEFAULT_LAYOUT: Layout = {
    pos: null,
    size: { w: 384, h: 384 },
};

function clampNum(value: number, min: number, max: number): number {
    return Math.min(Math.max(value, min), Math.max(min, max));
}

function readLayout(): Layout {
    if (typeof window === 'undefined') return DEFAULT_LAYOUT;
    try {
        const raw = localStorage.getItem(LAYOUT_KEY);
        if (raw !== null) {
            const parsed = JSON.parse(raw) as {
                pos?: { x?: unknown; y?: unknown } | null;
                size?: { w?: unknown; h?: unknown };
                // 旧版字段（吸附位 / 吸附态宽高）：只用来迁移尺寸
                mode?: unknown;
                snapWidth?: unknown;
                snapHeight?: unknown;
            };
            const pos =
                parsed.pos !== null &&
                parsed.pos !== undefined &&
                typeof parsed.pos.x === 'number' &&
                typeof parsed.pos.y === 'number'
                    ? { x: parsed.pos.x, y: parsed.pos.y }
                    : null;
            const w =
                typeof parsed.size?.w === 'number'
                    ? parsed.size.w
                    : typeof parsed.snapWidth === 'number'
                      ? parsed.snapWidth
                      : DEFAULT_LAYOUT.size.w;
            const h =
                typeof parsed.size?.h === 'number'
                    ? parsed.size.h
                    : typeof parsed.snapHeight === 'number'
                      ? parsed.snapHeight
                      : DEFAULT_LAYOUT.size.h;
            return { pos, size: { w, h } };
        }
        // 兼容上一版只存坐标的格式
        const legacy = localStorage.getItem(LEGACY_POS_KEY);
        if (legacy !== null) {
            const p = JSON.parse(legacy) as { x?: unknown; y?: unknown };
            if (typeof p.x === 'number' && typeof p.y === 'number') {
                return { ...DEFAULT_LAYOUT, pos: { x: p.x, y: p.y } };
            }
        }
    } catch {
        /* 坏数据 / 存储不可用：用缺省 */
    }
    return DEFAULT_LAYOUT;
}

function clampPos(x: number, y: number, width: number, height: number): { x: number; y: number } {
    const maxX = Math.max(0, window.innerWidth - Math.min(width, window.innerWidth));
    const maxY = Math.max(0, window.innerHeight - Math.min(height, window.innerHeight));
    return { x: Math.min(Math.max(0, x), maxX), y: Math.min(Math.max(0, y), maxY) };
}

/** 松手贴边：夹在视口内后，离屏幕边 ≤ SNAP_PX 就贴上去；其余按原位置 */
function snapPos(pos: { x: number; y: number }, size: { w: number; h: number }): { x: number; y: number } {
    const clamped = clampPos(pos.x, pos.y, size.w, size.h);
    let { x, y } = clamped;
    if (x <= SNAP_PX) x = 0;
    else if (x + size.w >= window.innerWidth - SNAP_PX) x = Math.max(0, window.innerWidth - size.w);
    if (y <= SNAP_PX) y = 0;
    else if (y + size.h >= window.innerHeight - SNAP_PX) y = Math.max(0, window.innerHeight - size.h);
    return { x, y };
}

function errorOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function hitsText(state: ChaosState | undefined): string {
    if (state === undefined) return '读状态中…';
    if (!state.enabled) return '模型故障模拟已关（纯转发）';
    return state.hits === 0
        ? '模型故障模拟已开，但还没有请求命中 —— 去任意房间发一句话'
        : `已命中 ${String(state.hits)} 次`;
}

function localText(state: ChaosState | undefined): string {
    if (state === undefined) return '';
    if (!state.enabled) return 'DOM 模拟已关';
    return state.hits === 0 ? 'DOM 模拟已开（等触发）' : `DOM 模拟已命中 ${String(state.hits)} 次`;
}

const SIM_LEVELS: ReadonlyArray<{ value: 'silent' | 'inbox' | 'os'; label: string; hint: string }> = [
    { value: 'silent', label: '静默', hint: '只记录进状态箱，不弹角标 / 不弹 OS' },
    { value: 'inbox', label: '站内', hint: '进状态箱待处理 + 角标' },
    { value: 'os', label: 'OS', hint: '进状态箱 + 弹一次 OS 系统通知' },
];

/** 通知模拟 / 异常花费模拟（Work #347 u3）：造状态式 / 一次性 notice、各 level 各一例、监控值例子。 */
function SimNoticeSection() {
    const [title, setTitle] = React.useState('模拟：自定义通知');
    const [body, setBody] = React.useState('来自模拟测试面板的通知');
    const [channel, setChannel] = React.useState('sim');
    const [kind, setKind] = React.useState('sim-condition');
    const [mode, setMode] = React.useState<'stateful' | 'once'>('stateful');
    const [level, setLevel] = React.useState<'silent' | 'inbox' | 'os'>('inbox');
    const [seconds, setSeconds] = React.useState('30');
    const [busy, setBusy] = React.useState(false);
    const [error, setError] = React.useState<string | undefined>(undefined);
    const [tab, setTab] = React.useState<'fault' | 'notice'>('fault');
    const [last, setLast] = React.useState<string | undefined>(undefined);

    const send = (input: SimulateNoticeInput): void => {
        setBusy(true);
        setError(undefined);
        devChaos
            .simulateNotice(input)
            .then((res) => {
                const notice = (res as { notice?: { title?: string } } | undefined)?.notice;
                setLast(notice?.title ?? input.title);
                setBusy(false);
            })
            .catch((cause: unknown) => {
                setError(errorOf(cause));
                setBusy(false);
            });
    };

    const quick = (
        label: string,
        dataAttr: string,
        input: SimulateNoticeInput,
    ): React.JSX.Element => (
        <Button
            variant="outline"
            size="xs"
            disabled={busy}
            {...{ [dataAttr]: input.title }}
            onClick={() => send(input)}
        >
            {label}
        </Button>
    );

    return (
        <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-2 text-xs" data-sim-notice>
            <div className="rounded-md border border-border bg-muted/30 px-2 py-1.5">
                <div className="font-medium">通知模拟 / 异常花费模拟</div>
                <p className="mt-0.5 text-muted-foreground">
                    造出来的 notice 进顶栏「状态箱」：状态式（有 condition）条件消失自动 resolved；一次性事件只能已读/忽略、留在历史。
                    level：静默（不弹角标）/ 站内（角标）/ OS（弹一次系统通知）。「异常花费」示例对应真实的 channel=cost 异常（我们破坏缓存）。
                </p>
            </div>
            <div className="flex flex-wrap items-center gap-1">
                {quick('状态式（30 秒后条件消失）', 'data-sim-stateful', {
                    mode: 'stateful',
                    channel: 'sim',
                    kind: 'sim-condition',
                    title: '模拟：状态式通知（30 秒后条件消失）',
                    body: '条件成立 → 待处理；30 秒后自动 resolved → 已解决历史。',
                    level: 'inbox',
                    resolveAfterSeconds: 30,
                })}
                {quick('一次性：一笔 $12 花费', 'data-sim-once', {
                    mode: 'once',
                    channel: 'cost',
                    kind: 'cost-event',
                    title: '模拟：一笔 $12 花费',
                    body: '一次性事件（无 condition）：只能已读/忽略，永远留在历史（不 resolved）。',
                    level: 'inbox',
                    evidence: { amount: 12, currency: 'USD' },
                })}
                {quick('异常花费：我们破坏缓存 3 次', 'data-sim-metric', {
                    mode: 'stateful',
                    channel: 'cost',
                    kind: 'cost-cache-bug',
                    title: '模拟：我们破坏缓存 3 次、多付 $0.12',
                    body: '异常花费示例（channel=cost，带 bugN / wasted 数值 evidence）；60 秒后条件消失自动 resolved。',
                    level: 'inbox',
                    evidence: { chatId: 'sim', bugN: 3, wasted: 0.12, currency: 'USD', costPath: '/cost/chat/sim' },
                    resolveAfterSeconds: 60,
                })}
            </div>
            <div className="flex flex-wrap items-center gap-1">
                <span className="text-muted-foreground">各通知形式：</span>
                {SIM_LEVELS.map((entry) => (
                    <React.Fragment key={entry.value}>
                        {quick(
                            `${entry.label}通知`,
                            `data-sim-level-${entry.value}`,
                            {
                                mode: 'once',
                                channel: 'system',
                                kind: 'sim-level',
                                title: `模拟：${entry.label}通知`,
                                body: `${entry.hint}（一次性事件，留在历史）`,
                                level: entry.value,
                            },
                        )}
                    </React.Fragment>
                ))}
            </div>
            <div className="flex flex-col gap-1 rounded-md border border-border px-2 py-1.5">
                <div className="flex items-center gap-1">
                    <Input
                        value={title}
                        onChange={(event) => setTitle(event.target.value)}
                        placeholder="标题"
                        className="h-7 min-w-0 flex-1 text-xs"
                    />
                    <Input
                        value={channel}
                        onChange={(event) => setChannel(event.target.value)}
                        placeholder="channel"
                        className="h-7 w-16 shrink-0 text-xs"
                        title="channel：watch / cost / system / sim"
                    />
                    <Input
                        value={kind}
                        onChange={(event) => setKind(event.target.value)}
                        placeholder="kind"
                        className="h-7 w-24 shrink-0 text-xs"
                        title="kind：自定义种类"
                    />
                </div>
                <Input
                    value={body}
                    onChange={(event) => setBody(event.target.value)}
                    placeholder="正文（一句话）"
                    className="h-7 text-xs"
                />
                <div className="flex flex-wrap items-center gap-1">
                    <span className="text-muted-foreground">类型：</span>
                    {(['stateful', 'once'] as const).map((value) => (
                        <button
                            key={value}
                            type="button"
                            onClick={() => setMode(value)}
                            className={`rounded-full px-2 py-0.5 ${
                                mode === value ? 'bg-primary text-primary-foreground' : 'bg-muted text-muted-foreground'
                            }`}
                        >
                            {value === 'stateful' ? '状态式' : '一次性'}
                        </button>
                    ))}
                    <span className="ml-2 text-muted-foreground">level：</span>
                    {SIM_LEVELS.map((entry) => (
                        <button
                            key={entry.value}
                            type="button"
                            onClick={() => setLevel(entry.value)}
                            title={entry.hint}
                            className={`rounded-full px-2 py-0.5 ${
                                level === entry.value
                                    ? 'bg-primary text-primary-foreground'
                                    : 'bg-muted text-muted-foreground'
                            }`}
                        >
                            {entry.label}
                        </button>
                    ))}
                    {mode === 'stateful' ? (
                        <>
                            <span className="ml-2 text-muted-foreground">N 秒后消失：</span>
                            <Input
                                value={seconds}
                                onChange={(event) => setSeconds(event.target.value)}
                                placeholder="留空=不消失"
                                className="h-7 w-20 text-xs"
                            />
                        </>
                    ) : null}
                </div>
                <div className="flex items-center gap-1">
                    <Button
                        variant="outline"
                        size="xs"
                        disabled={busy || title.trim() === ''}
                        data-sim-create
                        onClick={() => {
                            const parsed = Number.parseInt(seconds, 10);
                            const resolveAfterSeconds =
                                mode === 'stateful' && Number.isFinite(parsed) && parsed >= 0 && seconds.trim() !== ''
                                    ? parsed
                                    : undefined;
                            send({
                                mode,
                                channel: channel.trim() === '' ? 'sim' : channel.trim(),
                                kind: kind.trim() === '' ? 'sim-notice' : kind.trim(),
                                title: title.trim(),
                                body: body.trim(),
                                level,
                                ...(resolveAfterSeconds === undefined ? {} : { resolveAfterSeconds }),
                            });
                        }}
                    >
                        造一条 notice
                    </Button>
                    {last === undefined ? null : (
                        <span className="truncate text-muted-foreground" data-sim-last>
                            已造：{last}
                        </span>
                    )}
                </div>
            </div>
            {error === undefined ? null : <p className="text-destructive">{error}</p>}
        </div>
    );
}

export function ChaosDock({
    view,
    localChaos,
    hideLauncher = false,
    openSignal,
}: {
    view: string;
    localChaos?: ChaosLocalSource;
    /** 不画右下角悬浮折叠按钮（批 26 u68：入口改到助手标题栏的三点菜单） */
    hideLauncher?: boolean;
    /** 外部要求打开面板的信号（自增）；变了就展开 */
    openSignal?: number;
}) {
    const [open, setOpen] = React.useState(false);
    // 外部展开信号（只响应变化）：菜单里点「模拟测试」→ 展开面板
    const seenOpenSignal = React.useRef(openSignal);
    React.useEffect(() => {
        if (openSignal === undefined || openSignal === seenOpenSignal.current) return;
        seenOpenSignal.current = openSignal;
        setOpen(true);
    }, [openSignal]);
    const [state, setState] = React.useState<ChaosState | undefined>(undefined);
    const [presets, setPresets] = React.useState<readonly ChaosPreset[]>([]);
    const [localState, setLocalState] = React.useState<ChaosState | undefined>(undefined);
    const [category, setCategory] = React.useState('all');
    const [allViews, setAllViews] = React.useState(false);
    const [manual, setManual] = React.useState('');
    const [busy, setBusy] = React.useState(false);
    const [error, setError] = React.useState<string | undefined>(undefined);
    const [tab, setTab] = React.useState<'fault' | 'notice'>('fault');

    // ── 布局：悬浮框坐标（null = 缺省右下角）与尺寸 ──
    const dockRef = React.useRef<HTMLDivElement | null>(null);
    const [layout, setLayout] = React.useState<Layout>(() => readLayout());
    const [dragging, setDragging] = React.useState(false);
    const [resizing, setResizing] = React.useState(false);
    const dragRef = React.useRef<{ dx: number; dy: number; moved: boolean; startX: number; startY: number } | null>(
        null,
    );
    const resizeRef = React.useRef<{
        startX: number;
        startY: number;
        startW: number;
        startH: number;
        x: number;
        y: number;
    } | null>(null);
    const suppressClickRef = React.useRef(false);
    const endDragRef = React.useRef<(() => void) | null>(null);

    // 卸载时把挂着的拖动监听摘掉
    React.useEffect(() => () => endDragRef.current?.(), []);

    // 写盘（拖/改大小时不写，脱手后再落）
    React.useEffect(() => {
        if (dragging || resizing) return;
        try {
            localStorage.setItem(LAYOUT_KEY, JSON.stringify(layout));
        } catch {
            /* 存储不可用：本次会话仍生效 */
        }
    }, [layout, dragging, resizing]);

    // 浮动位置 / 视口变化时夹回可视区
    React.useEffect(() => {
        if (layout.pos === null) return;
        const clampNow = (): void => {
            if (dockRef.current === null) return;
            // 用**当前实际尺寸**夹（折叠态是那颗小按钮，不是面板的 384×384）：
            // 否则折叠时 y 被夹在 innerHeight-384，向下拖不动（批 21 / u51）
            const rect = dockRef.current.getBoundingClientRect();
            setLayout((prev) => {
                if (prev.pos === null) return prev;
                const next = clampPos(prev.pos.x, prev.pos.y, rect.width, rect.height);
                return next.x === prev.pos.x && next.y === prev.pos.y ? prev : { ...prev, pos: next };
            });
        };
        clampNow();
        window.addEventListener('resize', clampNow);
        return () => window.removeEventListener('resize', clampNow);
    }, [layout.pos, layout.size.w, layout.size.h, open]);

    // ── 拖动（折叠按钮 / 浮动面板标题栏）──
    //
    // 拖拽期间把 pointermove / pointerup 监听挂在 window 上（不依赖指针还留在框内）。
    // 不用 setPointerCapture：pointerdown 就捕获会把后续 click 的 target 抢到外层（折叠按钮点不开），
    // 而等到「移动 > 4px 才捕获」又会漏掉甩得快时的那次 move（指针已经离开框）→ 拖不动。
    const beginDrag = (event: React.PointerEvent<HTMLElement>): void => {
        if (event.button !== 0) return;
        const target = event.target as HTMLElement;
        if (target.closest('input,textarea,select,a,[data-no-drag]') !== null) return;
        const el = dockRef.current;
        if (el === null) return;
        suppressClickRef.current = false;
        const rect = el.getBoundingClientRect();
        // 当前渲染尺寸（折叠按钮 ≈ 100×32 / 展开面板 = layout.size）—— 拖拽边界与贴边都按它算，
        // 不能拿 layout.size 代替：折叠态用面板尺寸会把按钮夹在上半屏（批 21 / u51 向下拖不动）
        const size = { w: rect.width, h: rect.height };
        const drag = {
            dx: event.clientX - rect.left,
            dy: event.clientY - rect.top,
            moved: false,
            startX: event.clientX,
            startY: event.clientY,
        };
        dragRef.current = drag;
        setDragging(true);
        const onMove = (e: PointerEvent): void => {
            if (!dragRef.current || dragRef.current !== drag) return;
            if (!drag.moved && (Math.abs(e.clientX - drag.startX) > 4 || Math.abs(e.clientY - drag.startY) > 4)) {
                drag.moved = true;
            }
            if (!drag.moved) return;
            const next = clampPos(e.clientX - drag.dx, e.clientY - drag.dy, size.w, size.h);
            setLayout((prev) => ({ ...prev, pos: next }));
        };
        const finish = (): void => {
            window.removeEventListener('pointermove', onMove);
            window.removeEventListener('pointerup', finish);
            window.removeEventListener('pointercancel', finish);
            endDragRef.current = null;
            dragRef.current = null;
            setDragging(false);
            if (drag.moved) {
                suppressClickRef.current = true;
                // 松手贴边：只改位置（仍是同一块悬浮框，宽高不变）；贴边阙值按当前实际尺寸算
                setLayout((prev) =>
                    prev.pos === null ? prev : { ...prev, pos: snapPos(prev.pos, { w: size.w, h: size.h }) },
                );
            }
        };
        endDragRef.current = finish;
        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', finish);
        window.addEventListener('pointercancel', finish);
    };

    // ── 改大小（拖右下角，夹在视口内）──
    const beginResize = (event: React.PointerEvent<HTMLElement>): void => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.stopPropagation();
        const el = dockRef.current;
        if (el === null) return;
        const rect = el.getBoundingClientRect();
        resizeRef.current = {
            startX: event.clientX,
            startY: event.clientY,
            startW: rect.width,
            startH: rect.height,
            x: rect.left,
            y: rect.top,
        };
        try {
            event.currentTarget.setPointerCapture(event.pointerId);
        } catch {
            /* 已释放 */
        }
        setResizing(true);
    };

    const moveResize = (event: React.PointerEvent<HTMLElement>): void => {
        const r = resizeRef.current;
        if (r === null) return;
        const vw = window.innerWidth;
        const vh = window.innerHeight;
        const MIN_W = 300;
        const MIN_H = 200;
        const w = clampNum(r.startW + (event.clientX - r.startX), MIN_W, vw - r.x);
        const h = clampNum(r.startH + (event.clientY - r.startY), MIN_H, vh - r.y);
        setLayout((prev) => ({ ...prev, size: { w, h } }));
    };

    const endResize = (event: React.PointerEvent<HTMLElement>): void => {
        if (resizeRef.current === null) return;
        resizeRef.current = null;
        setResizing(false);
        try {
            event.currentTarget.releasePointerCapture(event.pointerId);
        } catch {
            /* 已释放 */
        }
    };

    const reload = React.useCallback(() => {
        devChaos
            .state()
            .then(setState)
            .catch((cause: unknown) => setError(errorOf(cause)));
        localChaos
            ?.state()
            .then(setLocalState)
            .catch((cause: unknown) => setError(errorOf(cause)));
    }, [localChaos]);

    React.useEffect(() => {
        if (!open) return;
        reload();
        devChaos
            .presets()
            .then(setPresets)
            .catch((cause: unknown) => setError(errorOf(cause)));
    }, [open, reload]);

    const run = (action: () => Promise<unknown>): void => {
        setBusy(true);
        setError(undefined);
        action()
            .then(() => reload())
            .catch((cause: unknown) => setError(errorOf(cause)))
            .finally(() => setBusy(false));
    };

    /** 按前缀分流：`dom:` 走浏览器本地注入器，其余照旧发出服务端 dev.apply */
    const applyFaults = (faults: readonly string[]): Promise<unknown> => {
        const domLines = faults.filter(isLocalChaosLine);
        const rest = faults.filter((line) => !isLocalChaosLine(line));
        const jobs: Promise<unknown>[] = [];
        if (rest.length > 0) jobs.push(devChaos.apply(rest));
        if (domLines.length > 0) {
            if (localChaos === undefined) return Promise.reject(new Error('当前页面没有挂 DOM 混沌注入器'));
            jobs.push(localChaos.apply(domLines));
        }
        return Promise.all(jobs);
    };

    const offAll = (): Promise<unknown> => {
        const jobs: Promise<unknown>[] = [devChaos.off()];
        if (localChaos !== undefined) jobs.push(localChaos.off());
        return Promise.all(jobs);
    };

    const floatingStyle: React.CSSProperties =
        layout.pos === null ? {} : { left: layout.pos.x, top: layout.pos.y };
    const floatingAnchorClass = layout.pos === null ? 'bottom-4 right-4' : '';

    // ── 折叠态（右下角按钮；hideLauncher 时没有入口，只等外部 openSignal）──
    if (!open) {
        if (hideLauncher) return null;
        return (
            <div
                ref={dockRef}
                data-chaos-dock
                className={`fixed z-50 ${floatingAnchorClass} ${dragging ? 'cursor-grabbing' : 'cursor-grab'}`}
                style={floatingStyle}
                onPointerDown={beginDrag}
            >
                <Button
                    variant="outline"
                    size="sm"
                    className="shadow-lg"
                    onClick={() => {
                        if (suppressClickRef.current) {
                            suppressClickRef.current = false;
                            return;
                        }
                        setOpen(true);
                    }}
                    title={`模拟测试 · 当前视图：${chaosViewLabel(view)} · 可拖动（拖到屏幕边贴边）`}
                >
                    <Zap className="size-3.5 text-amber-500" aria-hidden="true" />
                    模拟测试
                    {state?.enabled === true ? ' · 开' : ''}
                </Button>
            </div>
        );
    }

    const allPresets = [...presets, ...(localChaos?.presets ?? [])];
    const categories = ['all', ...chaosCategoriesOf(allPresets)];
    const visible = filterChaosPresets(allPresets, { view, category, includeAllViews: allViews });
    const hiddenCount = filterChaosPresets(allPresets, { view, category, includeAllViews: true }).length - visible.length;
    const anyEnabled = state?.enabled === true || localState?.enabled === true;

    const rootClass = `fixed z-50 ${floatingAnchorClass} flex flex-col overflow-hidden rounded-lg border border-border bg-background text-sm shadow-2xl`;
    const rootStyle: React.CSSProperties = { ...floatingStyle, width: layout.size.w, height: layout.size.h };

    return (
        <div ref={dockRef} data-chaos-dock className={rootClass} style={rootStyle}>
            {/* 标题栏（拖动把手）：当前视图 + 收起 */}
            <div
                className={`flex items-center gap-2 border-b border-border px-3 py-2 select-none ${
                    dragging ? 'cursor-grabbing' : 'cursor-grab'
                }`}
                onPointerDown={(event) => {
                    // 标题栏里的按钮不抢拖动
                    if ((event.target as HTMLElement).closest('button') !== null) return;
                    beginDrag(event);
                }}
                title="拖动移动位置（拖到屏幕边自动贴边）"
            >
                <Zap className="size-4 shrink-0 text-amber-500" aria-hidden="true" />
                <span className="font-medium">模拟测试</span>
                <span className="truncate rounded-full bg-muted px-1.5 py-px text-xs text-muted-foreground">
                    当前视图：{chaosViewLabel(view)}
                </span>
                <Button
                    variant="ghost"
                    size="xs"
                    className="ml-auto shrink-0"
                    onClick={() => setOpen(false)}
                    title="收起"
                    data-no-drag
                >
                    <X className="size-3.5" />
                </Button>
            </div>

            {/* 状态条：注入是否生效 / 命中次数 / 关掉 */}
            <div className="border-b border-border bg-muted/40 px-3 py-1.5 text-xs">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <span className={state?.enabled === true ? 'text-amber-500' : 'text-muted-foreground'}>
                        {hitsText(state)}
                    </span>
                    {state?.last !== undefined && (
                        <span className="truncate text-muted-foreground">
                            {new Date(state.last.at).toLocaleTimeString()} · {state.last.fault}
                        </span>
                    )}
                    {anyEnabled && (
                        <Button
                            variant="outline"
                            size="xs"
                            className="ml-auto"
                            disabled={busy}
                            onClick={() => run(offAll)}
                        >
                            关掉模拟
                        </Button>
                    )}
                </div>
                {state !== undefined && state.description.length > 0 && (
                    <ul className="mt-1 space-y-0.5 text-muted-foreground">
                        {state.description.map((line) => (
                            <li key={line} className="truncate" title={line}>
                                {line}
                            </li>
                        ))}
                    </ul>
                )}
                {localChaos !== undefined && localState !== undefined && (
                    <div className="mt-1 text-xs">
                        <span className={localState.enabled ? 'text-amber-500' : 'text-muted-foreground'}>
                            {localText(localState)}
                        </span>
                        {localState.description.length > 0 && (
                            <span className="text-muted-foreground"> · {localState.description.join(' / ')}</span>
                        )}
                    </div>
                )}
            </div>

            {/* 顶部页签：模型故障（原故障注入） / 通知与监控值模拟（Work #347 u3） */}
            <div className="flex items-center gap-1 border-b border-border px-3 py-1 text-xs" data-sim-tabs>
                {(['fault', 'notice'] as const).map((key) => (
                    <button
                        key={key}
                        type="button"
                        data-sim-tab={key}
                        onClick={() => setTab(key)}
                        className={`rounded-full px-2 py-0.5 ${
                            tab === key ? 'bg-primary text-primary-foreground' : 'bg-muted text-muted-foreground hover:bg-muted/70'
                        }`}
                    >
                        {key === 'fault' ? '模型故障' : '通知 / 监控值'}
                    </button>
                ))}
            </div>

            {tab === 'notice' ? (
                <SimNoticeSection />
            ) : (
                <>
            {/* 分类过滤 + 视图过滤（默认只看当前视图适用的；不够看就放开） */}
            <div className="flex flex-wrap items-center gap-1 border-b border-border px-3 py-1.5 text-xs">
                {categories.map((key) => (
                    <button
                        key={key}
                        type="button"
                        onClick={() => setCategory(key)}
                        className={`rounded-full px-2 py-0.5 ${
                            category === key
                                ? 'bg-primary text-primary-foreground'
                                : 'bg-muted text-muted-foreground hover:bg-muted/70'
                        }`}
                    >
                        {key === 'all' ? '全部' : chaosCategoryLabelOf(key)}
                    </button>
                ))}
                <button
                    type="button"
                    onClick={() => setAllViews((value) => !value)}
                    className={`ml-auto rounded-full px-2 py-0.5 ${
                        allViews ? 'bg-amber-500/20 text-amber-600' : 'text-muted-foreground hover:bg-muted'
                    }`}
                    title="不看当前视图，列出全部预设"
                >
                    {allViews ? '已显示全部视图' : `仅当前视图适用${hiddenCount > 0 ? `（+${String(hiddenCount)}）` : ''}`}
                </button>
            </div>

            {error !== undefined && (
                <p className="border-b border-border px-3 py-1 text-xs text-destructive">{error}</p>
            )}

            {/* 预设列表（滚动） */}
            <div className="flex min-h-0 flex-1 flex-col gap-1.5 overflow-y-auto p-2">
                {visible.length === 0 ? (
                    <div className="space-y-1 py-2 text-center text-xs text-muted-foreground">
                        <p>当前视图没有适用的预设</p>
                        {allViews ? null : (
                            <Button variant="outline" size="xs" onClick={() => setAllViews(true)}>
                                显示全部（{hiddenCount} 条）
                            </Button>
                        )}
                    </div>
                ) : (
                    visible.map((preset) => (
                        <div key={preset.id} className="rounded-md border border-border px-2 py-1.5">
                            <div className="flex items-center gap-1.5">
                                <span className="truncate text-xs font-medium">{preset.label}</span>
                                {preset.category !== undefined && (
                                    <span className="shrink-0 rounded-full bg-muted px-1.5 py-px text-xs text-muted-foreground">
                                        {chaosCategoryLabelOf(preset.category)}
                                    </span>
                                )}
                                <Button
                                    variant="outline"
                                    size="xs"
                                    className="ml-auto shrink-0"
                                    disabled={busy}
                                    onClick={() => run(() => applyFaults(preset.faults))}
                                >
                                    用这个
                                </Button>
                            </div>
                            <p className="mt-0.5 text-xs text-muted-foreground">{preset.note}</p>
                        </div>
                    ))
                )}
            </div>

            {/* 手写剧本（模型故障 / ctx: 前缀同一套 apply） */}
            <div className="flex items-center gap-2 border-t border-border p-2">
                <Input
                    value={manual}
                    placeholder="自定义：status=503,ctx:uncontrolled,dom:translate"
                    className="h-8 text-xs"
                    onChange={(event) => setManual(event.target.value)}
                />
                <Button
                    variant="outline"
                    size="xs"
                    disabled={busy || manual.trim() === ''}
                    onClick={() => run(() => applyFaults(manual.split(',').map((line) => line.trim())))}
                >
                    应用
                </Button>
            </div>
                </>
            )}

            {/* 改大小的把手：右下角 */}
            <div
                data-no-drag
                className="absolute bottom-0 right-0 z-10 size-4 cursor-nwse-resize"
                title="拖动改宽高"
                onPointerDown={beginResize}
                onPointerMove={moveResize}
                onPointerUp={endResize}
                onPointerCancel={endResize}
            />
        </div>
    );
}
