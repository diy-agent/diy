// devChaos.ts —— 设置页那块「故障注入」面板的服务端面（2026-12-21 起 prod 也可用）。
//
// 为什么它长在设置页而不是单独的 dev 面板：用户 2026-12-06 的原话是「开两个 app 验证很麻烦」。
// 那一跳（注入模型请求）现在落在 diy 自己的进程里，控制的入口就必须在**同一个窗口**里 ——
// 再开一个页面/进程去开关注入，等于换个地方继续麻烦。
//
// 三件纪律：
//   · 2026-12-21 用户：混沌测试 prod 也可用 —— `diy.dev.*` 生产实例也绑（缺省装配注入器），
//     设置页 / 悬浮框也不再按 `import.meta.env.DEV` 门控；
//   · 文案与观察点由**服务端给**（`dev.presets` 的 `note`）：写在前端就会与后端的剧本解析漂开；
//   · 命中次数要显示：那是「注入真的生效了吗」的唯一证据。没有它，人会对着一个没生效的
//     注入怀疑产品坏了（dev 仓那版代理踩过同样的坑）。

import { diy } from './store';

export interface ChaosPreset {
    id: string;
    label: string;
    faults: readonly string[];
    /** 该观察什么（服务端文案，前端不另写一份） */
    note: string;
    /** 分类（模型请求 / 呈现策略 / 换段 / 未检出破坏…） */
    category?: string;
    /** 适用的页面视图 key（如 `room:chat` / `room:next-request` / `settings:dev`） */
    views?: readonly string[];
}

export interface ChaosState {
    enabled: boolean;
    /** 生效中的剧本（原样，可读） */
    cites: readonly string[];
    /** 人话描述（每行一条） */
    description: readonly string[];
    /** 到目前为止命中了几次 */
    hits: number;
    /** 最近一次触发 */
    last?: { at: number; fault: string; path: string };
}

export interface ChaosApplyResult {
    state: ChaosState;
    /** 认不出、被忽略的行（命令行 / 手输时给回显） */
    rejected: readonly string[];
}

export interface SimulateNoticeInput {
    mode: 'stateful' | 'once';
    channel?: string;
    kind?: string;
    title: string;
    body?: string;
    level?: 'silent' | 'inbox' | 'os';
    evidence?: Record<string, unknown>;
    resolveAfterSeconds?: number;
}

export const devChaos = {
    state(): Promise<ChaosState> {
        return diy.dev.state() as Promise<ChaosState>;
    },
    apply(faults: readonly string[]): Promise<ChaosApplyResult> {
        return diy.dev.apply({ faults: [...faults] }) as Promise<ChaosApplyResult>;
    },
    off(): Promise<ChaosState> {
        return diy.dev.off() as Promise<ChaosState>;
    },
    async presets(): Promise<readonly ChaosPreset[]> {
        const payload = (await diy.dev.presets()) as { presets?: readonly ChaosPreset[] };
        return payload.presets ?? [];
    },
    /** 模拟测试：造一条 notice（状态式 / 一次性；level 静默/站内/OS） */
    simulateNotice(input: SimulateNoticeInput): Promise<unknown> {
        return diy.dev.simulateNotice(input);
    },
};


/** 分类的中文标签（服务端给 category key，前端只管显示；缺省落「其他」） */
export const CHAOS_CATEGORY_LABEL: Record<string, string> = {
    network: '网络 / 上游',
    context: '上下文 / 缓存',
    dom: 'DOM / 外部干扰',
    other: '其他',
};

/**
 * 前端本地执行的混沌源（2026-12-23）：`dom:` 前缀的剧本不走服务端（打 /metrics / 模型 fetch），
 * 而是在浏览器里真实改 DOM + 触发判定 / 告警管线。预设也由它给，面板把它们拼进同一个列表与分类。
 */
export interface ChaosLocalSource {
    readonly presets: readonly ChaosPreset[];
    state(): Promise<ChaosState>;
    apply(faults: readonly string[]): Promise<ChaosApplyResult>;
    off(): Promise<ChaosState>;
}

/** 一行剧本是不是浏览器本地注入（`dom:` 前缀） */
export function isLocalChaosLine(line: string): boolean {
    return line.trim().startsWith('dom:');
}

export function chaosCategoryLabelOf(category: string): string {
    return CHAOS_CATEGORY_LABEL[category] ?? category;
}

/** 面板里出现过的分类（按固定顺序，没出现的跳过） */
export function chaosCategoriesOf(presets: readonly ChaosPreset[]): string[] {
    const seen = new Set(presets.map((p) => p.category ?? 'other'));
    return Object.keys(CHAOS_CATEGORY_LABEL).filter((key) => seen.has(key));
}

/** 当前视图 key → 给人看的一句话 */
export function chaosViewLabel(view: string): string {
    if (view === 'room:chat') return '对话';
    if (view === 'room:trace') return '执行';
    if (view === 'room:next-request') return '下次请求';
    if (view.startsWith('settings:')) return `设置 · ${view.slice('settings:'.length)}`;
    if (view.startsWith('status:')) return '所有房间';
    if (view.startsWith('usage:')) return '用量花费';
    return view;
}

/** 按「当前视图 + 分类」筛预设；`includeAllViews` = 显示全部（不看视图适用性） */
export function filterChaosPresets(
    presets: readonly ChaosPreset[],
    opts: { view: string; category: string; includeAllViews?: boolean },
): ChaosPreset[] {
    return presets.filter((preset) => {
        if (opts.category !== 'all' && (preset.category ?? 'other') !== opts.category) return false;
        if (opts.includeAllViews === true) return true;
        return preset.views === undefined || preset.views.includes(opts.view);
    });
}
