// swipe.tsx —— 通用「横向滑动逐栏收起/恢复」手势（macOS 触控板手势感）。
//
// 2026-12-25 用户：把 quant /stock 的三栏滑动设计做成 workbench 通用能力；
//   · 栏 = 横向 viewset 栏（left / right 区域）+ 左侧导航（host 通过 navLane 传进来）
//   · 有几个栏算几档 —— 不写死三栏；顺序 = 画面从左到右（导航 → 左 → 右）
//   · 左滑从最左逐个收起、右滑从最右逐个恢复；上下区域不参与（只认横向 deltaX）
//
// 为什么不用 carousel 类库（embla / swiper）：它们是「等宽 slide 轮播」模型，
// 不适合可变宽的分栏收起；react-resizable-panels 只管尺寸、没有手势。选 `motion`：
// MotionValue + 弹簧吸附（与 quant 同库），但实现上规避了 quant 的抖动来源：
//   · 手势期间**直接改栏元素的内联 flex**（不经 React 重渲染）；落档后才提交开合状态
//   · 栏内内容保持「展开宽度」（`--wb-lane-full` + `min-width`），只有外层宽在变 ——
//     内容不逐帧 reflow
//   · wheel 事件按 rAF 合并；吸附用带速度投影的弹簧（打断时可以接着滑）
//   · 越界橡皮筋（iOS 式），松手/停手 110ms 后按位移 + 速度投影吸附到最近一档

import * as React from 'react';

import { animate, motionValue, type AnimationPlaybackControls, type MotionValue } from 'motion/react';
import { flushSync } from 'react-dom';

import { getSwipeParams } from './swipeParams';

/** 一栏（手势可收起的横向栏）*/
export interface SwipeFoldLane {
    /** 稳定 id（日志 / 调试用） */
    id: string;
    /** 当前展开态（React 权威态） */
    open: boolean;
    /** 提交开合（手势落档后调；只有确实变化时消费者才应切换） */
    onOpenChange(open: boolean): void;
    /** 栏元素选择器（手势期间直接写它的 style，绕开 React 重渲染） */
    selector: string;
    /** 收起态占的宽度（bar = 0 / strip = 28） */
    collapsedWidth?: number;
    /** 展开态宽度提示（DOM 量不到时的兜底） */
    widthHint?: number;
    /** 连宽度提示都没有时的兜底值 */
    fallbackWidth?: number;
}

export interface LaneGeom {
    id: string;
    selector: string;
    /** 展开宽度 */
    full: number;
    /** 收起宽度 */
    cw: number;
    /** 手势开始时的实际宽度 */
    start: number;
    /** 手势开始时的开合状态（提交时对比用；乐观打开后以最新 lanesRef 为准） */
    openAtStart: boolean;
    /** x > 0（收起方向）的分配起点 / 可收量 */
    shrinkStart: number;
    shrinkCap: number;
    /** x < 0（展开方向）的分配起点 / 可展量 */
    growStart: number;
    growCap: number;
}

interface GestureState {
    lanes: LaneGeom[];
    stops: number[];
    x: number;
    samples: Array<{ t: number; dx: number }>;
    settle: number | null;
    raf: number | null;
    pending: number | null;
    token: number;
    saved: SavedLaneStyle[];
}

/** 栏元素手势期会碰到的内联样式快照（五项一起读 / 一起比） */
export interface LaneStyleSnapshot {
    flex: string;
    width: string;
    maxWidth: string;
    minWidth: string;
    fullVar: string;
}

/**
 * 手势期间直接写的内联样式快照。
 *
 * `prev` = 写之前的原值（清理时还原）；`last` = 我们最后写进去的值（**写后读回**，
 * 即浏览器实际序列化出来的那份，见 applyLaneStyle）—— 清理时只有**元素上现在还是
 * 我们写的那个值**才还原：落档提交开合状态后 React 可能已经重写了同一份内联样式
 * （如折叠条 `flex: 0 0 28px`），那时必须以 React 的为准，不能被我们抹掉。
 */
export interface SavedLaneStyle {
    el: HTMLElement;
    prev: LaneStyleSnapshot;
    last: LaneStyleSnapshot;
    /**
     * 落档提交后 React 重渲染过这枚元素的内联 `flex`（区域折叠条 / 展开态）——
     * 那时 DOM 上的 `flex` 是 React 的权威值，不能按「还是我们写的值」盖回 `prev`：
     * 折叠宽正好等于手势最后那一帧时两串完全一样，会误判成我们写的。
     */
    reactStyled?: boolean;
}

function readLaneStyle(el: HTMLElement): LaneStyleSnapshot {
    return {
        flex: el.style.flex,
        width: el.style.width,
        maxWidth: el.style.maxWidth,
        minWidth: el.style.minWidth,
        fullVar: el.style.getPropertyValue('--wb-lane-full'),
    };
}

/**
 * 手势期间把栏宽写到元素内联样式上（首次写时记下原值；之后每帧只改宽度三项）。
 * 自定义属性与 min-width 只在首次写：它们在整个手势里不变，每帧重写会 invalidation 整棵子树。
 */
export function applyLaneStyle(
    el: HTMLElement,
    saved: SavedLaneStyle[],
    width: number,
    full: number,
): SavedLaneStyle {
    const w = `${width.toFixed(1)}px`;
    const fullStr = `${full.toFixed(1)}px`;
    let entry = saved.find((item) => item.el === el);
    if (entry === undefined) {
        const prev = readLaneStyle(el);
        el.style.minWidth = '0';
        el.style.setProperty('--wb-lane-full', fullStr);
        entry = { el, prev, last: readLaneStyle(el) };
        saved.push(entry);
    }
    el.style.flex = `0 0 ${w}`;
    el.style.width = w;
    el.style.maxWidth = w;
    // `last` 必须记「浏览器实际序列化出来的值」而不是我们给的字符串：CSSOM 会把
    // `450.0px` 归一成 `450px`（width / flex 简写都会），清理时拿字符串比对就永远不等
    // → 内联宽度永远不被还原 → 栏宽冻结在最后一次手势的宽度（批 32 之后实测：滑动
    // 收栏后再拖宽侧栏，超出的部分被 overflow:hidden 裁掉、把手也点不到）。读回比对
    // 才对得上浏览器真正存下来的那份值。
    entry.last = readLaneStyle(el);
    return entry;
}

/** 清理一条：只还原「还是我们写的值」的属性（React 重渲染后写进去的值一律保留） */
export function restoreLaneStyle(item: SavedLaneStyle): void {
    const cur = readLaneStyle(item.el);
    if (item.reactStyled !== true && cur.flex === item.last.flex) item.el.style.flex = item.prev.flex;
    if (cur.width === item.last.width) item.el.style.width = item.prev.width;
    if (cur.maxWidth === item.last.maxWidth) item.el.style.maxWidth = item.prev.maxWidth;
    if (cur.minWidth === item.last.minWidth) item.el.style.minWidth = item.prev.minWidth;
    if (cur.fullVar === item.last.fullVar) {
        if (item.prev.fullVar === '') item.el.style.removeProperty('--wb-lane-full');
        else item.el.style.setProperty('--wb-lane-full', item.prev.fullVar);
    }
}

const VELOCITY_WINDOW_MS = 90;
/**
 * 本浏览器是否会补发「手势结束」的零 delta wheel 事件（有些平台/浏览器会，例如 macOS 的 Chrome / Safari）。
 * **用观察到的行为事实判决，不按平台名猜**（平台名属 OS 策略层的事，renderer 也没有 OS 策略层）。
 * 首次到手势结束事件前按不支持（= 短停顿容限）处理。
 */
let wheelEndEventSeen = false;

/** 越界橡皮筋（iOS 式）：越界 v px → 实际位移（增益递减） */
export function rubber(v: number): number {
    const dim = getSwipeParams().rubberDim;
    const over = Math.max(0, v);
    return dim * (1 - 1 / ((over * 0.55) / dim + 1));
}

function clamp(v: number, lo: number, hi: number): number {
    return Math.min(hi, Math.max(lo, v));
}

/** 明确标了「这里别抢滑动」的元素（调试面板自己等）；输入框不再一律拦（u95） */
const IGNORE_SELECTOR = '[data-swipe-ignore]';
/** 从视口左右边缘多宽内起手 → 优先切栏（不受下面滚动容器阻挡；类似 macOS 边缘手势） */
const EDGE_PRIORITY_PX = 24;

const overflowCache = new WeakMap<Element, string>();
function overflowXOf(el: Element): string {
    let value = overflowCache.get(el);
    if (value === undefined) {
        value = getComputedStyle(el).overflowX;
        overflowCache.set(el, value);
    }
    return value;
}

function blockedByTarget(
    target: EventTarget | null,
    container: HTMLElement,
    deltaX: number,
    clientX: number,
): boolean {
    if (!(target instanceof Element)) return false;
    if (target.closest(IGNORE_SELECTOR) !== null) return true;
    // 从窗口左右边缘起手：无论指针下是不是编辑器/滚动区，一律切栏
    if (clientX <= EDGE_PRIORITY_PX || clientX >= window.innerWidth - EDGE_PRIORITY_PX) return false;
    let el: Element | null = target;
    while (el !== null && el !== container) {
        if (el instanceof HTMLElement) {
            const ox = overflowXOf(el);
            // 滚动链：这个容器还能朝手势方向横向滚 → 这一下归它（不 preventDefault）；
            // 滚到边界后继续滑 → canScroll 为 false → 落到下面 → 接管切栏。
            if ((ox === 'auto' || ox === 'scroll') && el.scrollWidth > el.clientWidth + 1) {
                const canScroll = deltaX > 0 ? el.scrollLeft + el.clientWidth < el.scrollWidth - 1 : el.scrollLeft > 1;
                if (canScroll) return true;
            }
        }
        el = el.parentElement;
    }
    return false;
}

/** 把 x（收起行程 px）换算成某一栏的宽度 */
export function widthAt(geom: LaneGeom, x: number): number {
    if (x > 0 && geom.shrinkCap > 0) {
        const amt = clamp(x - geom.shrinkStart, 0, geom.shrinkCap);
        return geom.start - amt;
    }
    if (x < 0 && geom.growCap > 0) {
        const amt = clamp(-x - geom.growStart, 0, geom.growCap);
        return geom.start + amt;
    }
    return geom.start;
}

export interface UseSwipeFoldsResult {
    /** 是否正在手势 / 吸附中（可用来画提示、禁用其它过渡） */
    swiping: boolean;
}

/**
 * 绑定横向手势：在 `containerRef` 上监听 wheel（触控板双指左右滑），
 * 驱动 `lanes` 里各栏的宽度（直接写 DOM），落档后提交各栏开合状态。
 */
export function useSwipeFolds({
    containerRef,
    lanes,
    enabled = true,
}: {
    containerRef: React.RefObject<HTMLElement | null>;
    lanes: readonly SwipeFoldLane[];
    enabled?: boolean;
}): UseSwipeFoldsResult {
    const [swiping, setSwiping] = React.useState(false);
    const lanesRef = React.useRef(lanes);
    lanesRef.current = lanes;
    const enabledRef = React.useRef(enabled);
    enabledRef.current = enabled;

    /** 记忆每栏展开宽度（收起时 DOM 量不到完整宽度） */
    const fullMemo = React.useRef<globalThis.Map<string, number>>(new globalThis.Map());
    const travel: MotionValue<number> = React.useMemo(() => motionValue(0), []);
    const activeRef = React.useRef<GestureState | null>(null);
    const animRef = React.useRef<AnimationPlaybackControls | null>(null);

    const findLaneEl = React.useCallback(
        (selector: string): HTMLElement | null => {
            const container = containerRef.current;
            if (container === null) return null;
            return container.querySelector<HTMLElement>(selector);
        },
        [containerRef],
    );

    /** 把当前行程 x 写到各栏 DOM（宽度 + 保持内容不 reflow 的 --wb-lane-full） */
    const applyGeometry = React.useCallback(
        (gesture: GestureState, x: number): void => {
            const container = containerRef.current;
            if (container === null) return;
            for (const geom of gesture.lanes) {
                const width = widthAt(geom, x);
                // 展开方向：宽度一超过收起宽就乐观打开（不管元素在不在 —— nav 常驻 rail、strip
                // 折叠条也是常驻元素）。只在 el 不存在时才开的话，这些栏会一直到吸附完成
                // 才切展开内容 → 看起来「展开了但半秒后才刷新」。
                // flushSync 同步提交：新挂载的 bar 栏同一帧就写宽度，不会先画一帧全宽。
                if (width > geom.cw + 0.5) {
                    const lane = lanesRef.current.find((item) => item.id === geom.id);
                    if (lane !== undefined && !lane.open) flushSync(() => lane.onOpenChange(true));
                }
                const el = findLaneEl(geom.selector);
                if (el === null) continue;
                if (width <= geom.cw && geom.start <= geom.cw) continue;
                applyLaneStyle(el, gesture.saved, width, geom.full);
            }
            void container;
        },
        [containerRef, findLaneEl],
    );
    const applyGeometryRef = React.useRef(applyGeometry);
    applyGeometryRef.current = applyGeometry;

    /** 手势开始：按当前实际宽度建快照（长度 / 档位都随实际存在的栏动态算） */
    const beginGesture = React.useCallback((): GestureState => {
        const container = containerRef.current;
        const lanesNow = lanesRef.current;
        const geoms: LaneGeom[] = [];
        for (const lane of lanesNow) {
            const cw = lane.collapsedWidth ?? 0;
            const el = container === null ? null : container.querySelector<HTMLElement>(lane.selector);
            let start = cw;
            if (el !== null) {
                const rect = el.getBoundingClientRect();
                if (rect.width > 0.5 && lane.open) start = rect.width;
            }
            if (lane.open && start > cw) {
                fullMemo.current.set(lane.id, start);
            }
            const remembered = fullMemo.current.get(lane.id);
            const full = Math.max(
                start,
                cw,
                remembered ??
                    lane.widthHint ??
                    lane.fallbackWidth ??
                    Math.max(320, cw),
            );
            geoms.push({
                id: lane.id,
                selector: lane.selector,
                full,
                cw,
                start: clamp(start, cw, full),
                openAtStart: lane.open,
                shrinkStart: 0,
                shrinkCap: 0,
                growStart: 0,
                growCap: 0,
            });
        }
        // 收起方向：从左到右逐个收（画面顺序 = lanes 顺序）
        let acc = 0;
        for (const geom of geoms) {
            const cap = Math.max(0, geom.start - geom.cw);
            geom.shrinkStart = acc;
            geom.shrinkCap = cap;
            acc += cap;
        }
        const shrinkTotal = acc;
        // 展开方向：从右到左逐个展开（与收起镜像）
        acc = 0;
        for (let i = geoms.length - 1; i >= 0; i -= 1) {
            const geom = geoms[i]!;
            const cap = Math.max(0, geom.full - geom.start);
            geom.growStart = acc;
            geom.growCap = cap;
            acc += cap;
        }
        const growTotal = acc;
        const stops: number[] = [];
        let accNeg = 0;
        for (let i = geoms.length - 1; i >= 0; i -= 1) {
            const geom = geoms[i]!;
            if (geom.growCap > 0) {
                accNeg += geom.growCap;
                stops.push(-accNeg);
            }
        }
        stops.sort((a, b) => a - b);
        stops.push(0);
        let accPos = 0;
        for (const geom of geoms) {
            if (geom.shrinkCap > 0) {
                accPos += geom.shrinkCap;
                stops.push(accPos);
            }
        }
        void shrinkTotal;
        void growTotal;
        return {
            lanes: geoms,
            stops,
            x: 0,
            samples: [],
            settle: null,
            raf: null,
            pending: null,
            token: 0,
            saved: [],
        };
    }, [containerRef]);

    const cleanup = React.useCallback(
        (gesture: GestureState): void => {
            if (gesture.settle !== null) window.clearTimeout(gesture.settle);
            if (gesture.raf !== null) cancelAnimationFrame(gesture.raf);
            for (const item of gesture.saved) restoreLaneStyle(item);
            // 摘属性的顺序要分两步（否则过渡会在从旧宽变到新宽的那一刻被重新打开）：
            //   1. 先摘 data-wb-swiping → 手势期的 min-width: var(--wb-lane-full) 失效
            //   2. 强制一次样式计算（此时 data-wb-no-transition 还在 → 过渡仍是关的）→ 浏览器
            //      在无过渡的状态下记下新宽（aside: 28）
            //   3. 最后摘 data-wb-no-transition → 宽度未变，不会补播 transition-[width]
            containerRef.current?.removeAttribute('data-wb-swiping');
            void containerRef.current?.getBoundingClientRect();
            containerRef.current?.removeAttribute('data-wb-no-transition');
            if (activeRef.current === gesture) activeRef.current = null;
            animRef.current = null;
            setSwiping(false);
        },
        [containerRef],
    );

    /** 吸附结束：按最终宽度决定各栏开合并提交 */
    const finish = React.useCallback(
        (gesture: GestureState, target: number): void => {
            if (activeRef.current !== gesture || gesture.token !== 0) return;
            gesture.token = 1;
            const changes: Array<{ lane: SwipeFoldLane; desired: boolean }> = [];
            for (const geom of gesture.lanes) {
                const finalWidth = widthAt(geom, target);
                const desired = finalWidth > geom.cw + 0.5;
                const lane = lanesRef.current.find((item) => item.id === geom.id);
                if (lane !== undefined && lane.open !== desired) changes.push({ lane, desired });
            }
            setSwiping(false);
            // 开合状态必须**同步提交**、紧接着同步清理内联宽度（同一帧内）：
            //   · 先提交、后清理（原来是 rAF 等一帧）→ 中间不会有一帧栏宽由内容撑开又缩回；
            //   · 提交时 data-wb-swiping 还在 → CSS 里禁掉了栏内过渡（Sidebar 自带
            //     transition-[width] 200ms），不会从旧宽开始播动画；
            //   · 清理时只还原仍是我们写的样式值，React 新写的（折叠条 flex）保留。
            if (changes.length > 0) {
                flushSync(() => {
                    for (const change of changes) change.lane.onOpenChange(change.desired);
                });
                // 提交之后 React 重渲染的区域会用内联 style 写回它的权威 flex（折叠条 /
                // 展开态）；标一下，清理时不再拿手势前的 `prev` 盖回去（见 SavedLaneStyle）。
                for (const change of changes) {
                    const el = findLaneEl(change.lane.selector);
                    if (el === null || !el.hasAttribute('data-area')) continue;
                    const item = gesture.saved.find((saved) => saved.el === el);
                    if (item !== undefined) item.reactStyled = true;
                }
            }
            cleanup(gesture);
        },
        [cleanup],
    );

    // travel 变化 → 写 DOM（弹簧动画每帧与手势 rAF 合并都走这里）
    React.useEffect(() => {
        const unsubscribe = travel.on('change', (value) => {
            const gesture = activeRef.current;
            if (gesture === null) return;
            applyGeometryRef.current(gesture, value);
        });
        return () => unsubscribe();
    }, [travel]);

    // wheel 手势（非 passive：要 preventDefault 掉横向滚动）
    React.useEffect(() => {
        const container = containerRef.current;
        if (container === null) return;

        const velocityOf = (gesture: GestureState): number => {
            const lastT = gesture.samples.length > 0 ? gesture.samples[gesture.samples.length - 1]!.t : 0;
            const recent = gesture.samples.filter((sample) => lastT - sample.t < VELOCITY_WINDOW_MS);
            const totalDx = recent.reduce((sum, sample) => sum + sample.dx, 0);
            const span = recent.length > 0 ? Math.max(16, lastT - recent[0]!.t) : VELOCITY_WINDOW_MS;
            return totalDx / span; // px/ms
        };

        const settle = (): void => {
            const gesture = activeRef.current;
            if (gesture === null) return;
            gesture.settle = null;
            const velocity = velocityOf(gesture);
            gesture.samples = [];
            const params = getSwipeParams();
            let target = gesture.stops[0] ?? 0;
            let bestDist = Number.POSITIVE_INFINITY;
            const flick = Math.abs(velocity) >= params.flickSpeed;
            const projected = travel.get() + (flick ? velocity * params.projectMs : 0);
            for (const stop of gesture.stops) {
                const dist = Math.abs(stop - projected);
                if (dist < bestDist) {
                    bestDist = dist;
                    target = stop;
                }
            }
            animRef.current?.stop();
            const from = travel.get();
            const dist = Math.abs(target - from);
            // 已经停在目标档（滑到停点附近停手）：不用再播动画，直接落档 —— 否则白白等
            // 110ms settle + 260ms 弹簧才切开合状态，看起来就是「缩到位了过会儿才刷新」。
            if (dist < 1) {
                animRef.current = null;
                finish(gesture, target);
                return;
            }
            // 临界阻尼（bounce: 0）：绝不能过冲 —— 过冲越过某一档的停点会让**相邻栏**
            // 先缩一点再弹回（用户反馈的「滑入紧缩状态还在抖」），而且欠阻尼要 ~0.7s 才
            // 收敛 → 开合状态提交得晚。时长按距离缩：近的档 0.14s 就吸完。
            const durationMs = clamp(
                params.springBaseMs + dist / params.springPerPx,
                params.springMinMs,
                params.springMaxMs,
            );
            const controls = animate(travel, target, {
                type: 'spring',
                bounce: 0,
                duration: durationMs / 1000,
                velocity: velocity * 1000,
                restDelta: 0.1,
                restSpeed: 0.1,
            });
            animRef.current = controls;
            void Promise.resolve(controls).then(
                () => {
                    if (animRef.current === controls) {
                        animRef.current = null;
                        finish(gesture, target);
                    }
                },
                () => undefined,
            );
        };

        const onWheel = (event: WheelEvent): void => {
            if (!enabledRef.current) return;
            if (lanesRef.current.length === 0) return;
            // macOS 触控板手势结束时补发一个零 delta 的 wheel 事件（双指离开 / 动量结束）——
            // 这才是「手势结束」的信号：停手但双指还在板上时不会有它，宽度必须保持不动
            // （用户：停住都稳定、和手势一致，只有快速滑后离开才会自动吸附）。
            if (event.deltaX === 0 && event.deltaY === 0) {
                // 观察到「手势结束」信号：本浏览器支持零 delta 结束事件（之后慢速手势可等它落档）
                wheelEndEventSeen = true;
                const active = activeRef.current;
                if (active !== null) {
                    if (active.settle !== null) {
                        window.clearTimeout(active.settle);
                        active.settle = null;
                    }
                    settle();
                }
                return;
            }
            // 只认横向手势（触控板双指左右滑）；竖滑仍归页面滚动
            // 横向为主就认手势：原 1.15 倍门槛会把带一点竖向抖动的快速横滑事件丢掉（阻滞感）
            const params = getSwipeParams();
            if (Math.abs(event.deltaX) <= Math.abs(event.deltaY) * params.directionRatio) return;
            // blockedByTarget 要读 scrollWidth/clientWidth（强制同步布局）。手势开始后
            // 每帧再查一次会在长对话上每个 wheel 事件都强制一次 layout → 掉帧。
            // 只在「还没开始手势」时判一次（手势中已经 preventDefault 了）。
            let gesture = activeRef.current;
            if (gesture === null && blockedByTarget(event.target, container, event.deltaX, event.clientX)) return;
            if (event.cancelable) event.preventDefault();

            // 正在吸附时被手指打断：停掉弹簧，按当前 x 接着滑（同一份快照）
            if (animRef.current !== null) {
                animRef.current.stop();
                animRef.current = null;
            }
            if (gesture === null) {
                gesture = beginGesture();
                gesture.x = 0;
                travel.set(0);
                activeRef.current = gesture;
                container.setAttribute('data-wb-swiping', 'true');
                container.setAttribute('data-wb-no-transition', 'true');
                setSwiping(true);
            }
            const min = gesture.stops[0] ?? 0;
            const max = gesture.stops[gesture.stops.length - 1] ?? 0;
            const dx = event.deltaX * params.gain;
            const raw = gesture.x + dx;
            let next = raw;
            if (raw < min) next = min - rubber(min - raw);
            else if (raw > max) next = max + rubber(raw - max);
            gesture.x = next;
            gesture.samples.push({ t: performance.now(), dx });
            if (gesture.samples.length > 8) gesture.samples.shift();
            // 落档计时：
            //   · 快滑（≥ 0.22 px/ms，含快速甩后离开的动量）→ 110ms 内落档吸附；
            //   · 慢速且本浏览器会补零 delta 结束事件（已观察到）：双指停在板上时本来就没有
            //     wheel 事件，靠「手势结束」事件落档，只留一个很长的兑底；
            //   · 其它情况（没有结束事件）：用 420ms 停顿容限。
            const speed = Math.abs(velocityOf(gesture));
            if (gesture.settle !== null) window.clearTimeout(gesture.settle);
            if (speed >= params.slowSpeed) {
                gesture.settle = window.setTimeout(settle, params.settleMs);
            } else if (wheelEndEventSeen) {
                gesture.settle = window.setTimeout(settle, params.macFallbackMs);
            } else {
                gesture.settle = window.setTimeout(settle, params.settleSlowMs);
            }
            // wheel 事件按 rAF 合并（一帧只写一次 DOM）
            gesture.pending = next;
            if (gesture.raf === null) {
                gesture.raf = requestAnimationFrame(() => {
                    if (activeRef.current !== gesture) return;
                    gesture.raf = null;
                    const value = gesture.pending ?? gesture.x;
                    gesture.pending = null;
                    travel.set(value);
                });
            }
        };

        container.addEventListener('wheel', onWheel, { passive: false });
        return () => {
            container.removeEventListener('wheel', onWheel);
            const gesture = activeRef.current;
            if (gesture !== null) cleanup(gesture);
        };
    }, [containerRef, beginGesture, cleanup, finish, travel]);

    React.useEffect(
        () => () => {
            animRef.current?.stop();
            animRef.current = null;
        },
        [],
    );

    return { swiping };
}
