// model-table.tsx —— 模型表格：搜索 / 列选择 / 排序 / 账号·模态·能力筛选 / 启用开关。
//
// 2026-12-20 从 model-select.tsx 抽出来（用户：配置页的模型表要和 chat 里那张对齐 —— chat 那张
// 列更多、有排序与条件过滤）。聊天页「选择模型」弹窗与工作台「设置 → 模型」页共用这一份，
// 各写一份必然漂移（配置页原先只有 4 列 + 搜索）。组件纯 props：不认识具体 provider，也不猜默认。

import { ChevronDown, Columns3 } from 'lucide-react';
import * as React from 'react';

// ui-token-ok: 与 entity-chat 原 ModelSelectPanel 字号 / 尺寸一致（抽离不改外观）
const SIZE_10_5 = 'text-[10.5px]';
// ui-token-ok: 与 entity-chat 原 ModelSelectPanel 字号 / 尺寸一致
const SIZE_10 = 'text-[10px]';
// ui-token-ok: 与 entity-chat 原 ModelSelectPanel 字号 / 尺寸一致
const SIZE_11 = 'text-[11px]';
// ui-token-ok: 与 entity-chat 原 ModelSelectPanel 字号 / 尺寸一致
const MAX_H_54VH = 'max-h-[54vh]';
// ui-token-ok: 与 entity-chat 原 ModelSelectPanel 字号 / 尺寸一致
const MAX_W_280 = 'max-w-[280px]';

import {
    Button,
    DropdownMenu,
    DropdownMenuCheckboxItem,
    DropdownMenuContent,
    DropdownMenuGroup,
    DropdownMenuLabel,
    DropdownMenuSeparator,
    DropdownMenuTrigger,
} from '@diy-agent/ui-shadcn';

type SortKey = 'model' | 'account' | 'context' | 'input' | 'output' | 'cacheRead' | 'cacheWrite';

type ColKey =
    | 'enable'
    | 'model'
    | 'capability'
    | 'inputs'
    | 'account'
    | 'context'
    | 'input'
    | 'output'
    | 'cacheRead'
    | 'cacheWrite'
    | 'release'
    | 'updated';

interface ColDef {
    key: ColKey;
    label: string;
    sort?: SortKey;
    align?: 'left' | 'right';
    /** 固定列：不可隐藏（表列下拉里置灰且恒勾选） */
    fixed?: boolean;
}

const COLUMNS: readonly ColDef[] = [
    { key: 'enable', label: '启用', fixed: true },
    { key: 'model', label: '模型', sort: 'model', fixed: true },
    { key: 'capability', label: '能力' },
    { key: 'inputs', label: '模态' },
    { key: 'account', label: '账号', sort: 'account' },
    { key: 'context', label: '上下文', sort: 'context', align: 'right' },
    { key: 'input', label: 'in', sort: 'input', align: 'right' },
    { key: 'output', label: 'out', sort: 'output', align: 'right' },
    { key: 'cacheRead', label: '缓存读', sort: 'cacheRead', align: 'right' },
    { key: 'cacheWrite', label: '缓存写', sort: 'cacheWrite', align: 'right' },
    { key: 'release', label: '发布' },
    { key: 'updated', label: '更新' },
];

const ALL_COLS = COLUMNS.map((column) => column.key);
const FIXED_COLS = COLUMNS.filter((column) => column.fixed === true).map((column) => column.key);

/** 列选择的浏览端持久化键（存 chrome，下次打开面板还是上次那套） */
const COLS_STORAGE_KEY = 'entity-chat:model-table-cols';

/** 读列选择：没存过 / 存的东西坏了 = 默认全部列（固定列恒在） */
export function loadCols(): Set<ColKey> {
    try {
        const raw = localStorage.getItem(COLS_STORAGE_KEY);
        if (raw === null) return new Set(ALL_COLS);
        const parsed: unknown = JSON.parse(raw);
        if (!Array.isArray(parsed)) return new Set(ALL_COLS);
        const picked = new Set<ColKey>();
        for (const item of parsed) {
            if (typeof item === 'string' && (ALL_COLS as string[]).includes(item)) picked.add(item as ColKey);
        }
        for (const key of FIXED_COLS) picked.add(key);
        return picked;
    } catch {
        return new Set(ALL_COLS);
    }
}

export function saveCols(cols: ReadonlySet<ColKey>): void {
    try {
        localStorage.setItem(COLS_STORAGE_KEY, JSON.stringify([...cols]));
    } catch {
        /* 存不进去（隐私模式 / 配额）：本次会话内仍然生效 */
    }
}

/** 「能力」筛选条件（与 `capabilityText` 同一张表） */
const CAP_OPTIONS = [
    { key: 'reasoning', label: '推理' },
    { key: 'vision', label: '视觉' },
    { key: 'toolCall', label: '工具' },
    { key: 'attachment', label: '附件' },
    { key: 'structuredOutput', label: '结构化' },
] as const;

type CapKey = (typeof CAP_OPTIONS)[number]['key'];

/** 模型能力（目录透传；缺省 = 上游没声明） */
export interface ModelSelectCapabilities {
    reasoning?: boolean;
    vision?: boolean;
    toolCall?: boolean;
    attachment?: boolean;
    structuredOutput?: boolean;
    inputs?: readonly string[];
    outputs?: readonly string[];
    releaseDate?: string;
    lastUpdated?: string;
}

export interface ModelSelectOption {
    key: string; // account@provider/model
    providerId: string;
    providerName: string;
    account: string;
    modelId: string;
    modelName: string;
    /** 该行在目录里启用了吗（= model.yaml 的 filter 结果） */
    enabled: boolean;
    contextWindow?: number;
    cost?: { input: number; output: number; cacheRead?: number; cacheWrite?: number };
    /** 价目来自哪层（`spec` 快照 / `override` 覆盖）；无价目时缺省 */
    costSource?: 'spec' | 'override';
    /** 能力标记（目录透传；缺省 = 上游没声明） */
    capabilities?: ModelSelectCapabilities;
}

/** 能力标签（紧凑：推理 / 视觉 / 工具 / 附件 / 结构化）；没声明 = — */
function capabilityText(capabilities: ModelSelectCapabilities | undefined): string {
    if (capabilities === undefined) return '—';
    const out: string[] = [];
    if (capabilities.reasoning) out.push('推理');
    if (capabilities.vision) out.push('视觉');
    if (capabilities.toolCall) out.push('工具');
    if (capabilities.attachment) out.push('附件');
    if (capabilities.structuredOutput) out.push('结构化');
    return out.length === 0 ? '—' : out.join(' · ');
}

function contextLabel(n: number | undefined): string {
    if (n === undefined) return '—';
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n % 1_000_000 === 0 ? 0 : 1)}M`;
    return `${String(Math.round(n / 1000))}K`;
}

/** 模态列表（模型支持哪些输入 / 输出）；空 = 上游没声明 */
function modalText(list: readonly string[] | undefined): string {
    return list === undefined || list.length === 0 ? '—' : list.join('/');
}

const COST_SOURCE_LABEL: Record<'spec' | 'override', string> = {
    spec: '快照',
    override: '覆盖',
};

function accountKeyOf(option: ModelSelectOption): string {
    return option.account === '' ? option.providerId : `${option.account}@${option.providerId}`;
}

export interface ModelTableProps {
    /** 可选模型（扁平列表；由宿主从目录 / 模型 store 拍平） */
    options: readonly ModelSelectOption[];
    /** 行点击（选择模型）；不传 = 只是张表（配置页） */
    onPick?: (key: string) => void;
    /** 当前 modelKey（account@provider/model）；不传 = 不高亮 */
    current?: string;
    /** 启用/停用（单行或批量）；不传 = 不显示启用列与批量按钮 */
    onToggleEnabled?: (targets: readonly ModelSelectOption[], on: boolean) => void | Promise<void>;
    /**
     * 默认是否显示「未启用」的模型。
     *
     * 缺省 false（聊天页的选模型表：禁用的默认藏起来，要看用「显示禁用模型」开关）；
     * 配置页传 true —— 它本来就是来改开关的，关掉的也得看得见。
     */
    defaultShowDisabled?: boolean;
    /** 是否显示「账号」筛选那一排与「账号」列（配置页只有一家 provider，可隐藏） */
    showAccount?: boolean;
    /** 表格最大高度 class（弹窗 54vh；配置页 46vh） */
    maxHeightClass?: string;
    /** 搜索行右侧的额外动作（配置页的「＋ 添加模型」） */
    extraActions?: React.ReactNode;
    /** 没有行时的提示 */
    emptyText?: string;
}

/** 模型表格本体（搜索 / 筛选 / 列选择 / 排序 / 启用开关）；聊天弹窗与配置页共用 */
export function ModelTable({
    options,
    onPick,
    current,
    onToggleEnabled,
    defaultShowDisabled = false,
    showAccount = true,
    maxHeightClass = MAX_H_54VH,
    extraActions,
    emptyText = '没有匹配的模型 —— 放宽筛选，或先去配置页勾选模型。',
}: ModelTableProps) {
    const enableEnabled = onToggleEnabled !== undefined;
    const [query, setQuery] = React.useState('');
    const [account, setAccount] = React.useState('');
    const [sort, setSort] = React.useState<{ key: SortKey; desc: boolean }>({ key: 'model', desc: false });
    /** 可见列（默认全选；用户的下拉勾选结果存 chrome） */
    const [cols, setCols] = React.useState<Set<ColKey>>(loadCols);
    /** 切片：模态（空 = 不过滤；选中的必须全部支持） */
    const [modals, setModals] = React.useState<Set<string>>(() => new Set());
    /** 切片：能力（空 = 不过滤；选中的必须**全部**具备） */
    const [caps, setCaps] = React.useState<Set<CapKey>>(() => new Set());
    /** 是否显示未启用（禁用）的模型（缺省按 defaultShowDisabled，聊天页 = 隐藏） */
    const [showDisabled, setShowDisabled] = React.useState<boolean>(defaultShowDisabled);
    /** 开关写回中（避免连点把配置写乱） */
    const [saving, setSaving] = React.useState(false);
    const [error, setError] = React.useState<string>();

    const accounts = React.useMemo(() => {
        const seen = new Set<string>();
        const out: string[] = [];
        for (const option of options) {
            const key = option.account === '' ? option.providerId : `${option.account}@${option.providerId}`;
            if (seen.has(key)) continue;
            seen.add(key);
            out.push(key);
        }
        return out;
    }, [options]);

    /** 目录里出现过的全部模态（切片候选项） */
    const modalOptions = React.useMemo(() => {
        const seen = new Set<string>();
        for (const option of options) {
            for (const input of option.capabilities?.inputs ?? []) seen.add(input);
        }
        return [...seen].sort();
    }, [options]);

    const disabledCount = React.useMemo(
        () => options.filter((option) => !option.enabled).length,
        [options],
    );

    const keyword = query.trim().toLowerCase();
    const rows = React.useMemo(() => {
        const wanted = [...modals];
        const wantedCaps = [...caps];
        const filtered = options.filter(
            (option) =>
                (showDisabled || option.enabled) &&
                (account === '' || accountKeyOf(option) === account) &&
                // 切片：模型必须支持选中的全部模态（AND）
                wanted.every((modal) => (option.capabilities?.inputs ?? []).includes(modal)) &&
                // 切片：能力（AND —— 选「推理 + 视觉」= 两样都得有）
                wantedCaps.every((cap) => option.capabilities?.[cap] === true) &&
                (keyword === '' ||
                    option.modelId.toLowerCase().includes(keyword) ||
                    option.modelName.toLowerCase().includes(keyword) ||
                    option.providerName.toLowerCase().includes(keyword) ||
                    option.key.toLowerCase().includes(keyword)),
        );
        const valueOf = (option: ModelSelectOption): string | number => {
            switch (sort.key) {
                case 'model':
                    return option.modelId;
                case 'account':
                    return accountKeyOf(option);
                case 'context':
                    return option.contextWindow ?? -1;
                case 'input':
                    return option.cost?.input ?? -1;
                case 'output':
                    return option.cost?.output ?? -1;
                case 'cacheRead':
                    return option.cost?.cacheRead ?? -1;
                case 'cacheWrite':
                    return option.cost?.cacheWrite ?? -1;
            }
        };
        return [...filtered].sort((a, b) => {
            const av = valueOf(a);
            const bv = valueOf(b);
            const cmp =
                typeof av === 'number' && typeof bv === 'number' ? av - bv : String(av).localeCompare(String(bv));
            return sort.desc ? -cmp : cmp;
        });
    }, [options, account, keyword, sort, modals, caps, showDisabled]);

    // 打开时定位到当前模型所属账号（providers 异步到：等目录有了再定；用户手动切过就不再抢）
    const located = React.useRef(false);
    React.useEffect(() => {
        if (located.current) return;
        const hit = options.find((option) => option.key === current);
        if (hit !== undefined) {
            located.current = true;
            setAccount(accountKeyOf(hit));
            return;
        }
        // 模型不在目录（下架 / 没勾选）：至少定位到它所属的账号，别让用户从「全部」里找
        if (current !== undefined && current !== '') {
            const prefix = accounts.find((key) => current.startsWith(`${key}/`));
            if (prefix !== undefined) {
                located.current = true;
                setAccount(prefix);
            }
        }
    }, [options, current, accounts]);

    // 打开时把当前行滚到视口中央（只滚一次，之后用户自己排序 / 筛选不抢）
    const currentRowRef = React.useRef<HTMLTableRowElement | null>(null);
    const scrolled = React.useRef(false);
    React.useEffect(() => {
        if (scrolled.current || currentRowRef.current === null) return;
        scrolled.current = true;
        const id = requestAnimationFrame(() => currentRowRef.current?.scrollIntoView({ block: 'center' }));
        return () => cancelAnimationFrame(id);
    }, [rows]);

    /**
     * 批量改启用（全量重写该 provider 的 filter.exclude）：
     * 目录里 `enabled` 是 filter 的结果，写侧只有 include / exclude 两个键 ——
     * 用 exclude 把「不启用的模型」列出来（等价于默认全开 + 黑名单），
     * 全启用时把 filter 清空（`null` = 删键，不写空数组去冒充配置）。
     */
    const applyEnabled = React.useCallback(
        async (targets: readonly ModelSelectOption[], on: boolean): Promise<void> => {
            if (targets.length === 0 || saving || onToggleEnabled === undefined) return;
            setSaving(true);
            setError(undefined);
            await (async () => {
                await onToggleEnabled(targets, on);
            })().then(
                () => undefined,
                (cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)),
            );
            setSaving(false);
        },
        [onToggleEnabled, saving],
    );

    const toggleSort = (key: SortKey): void =>
        setSort((prev) => (prev.key === key ? { key, desc: !prev.desc } : { key, desc: false }));
    const mark = (key: SortKey): string => (sort.key === key ? (sort.desc ? ' ↓' : ' ↑') : '');
    const money = (v: number | undefined): string => (v === undefined ? '—' : `$${v}`);
    const toggleCol = (key: ColKey): void => {
        if (FIXED_COLS.includes(key)) return;
        setCols((prev) => {
            const next = new Set(prev);
            if (next.has(key)) next.delete(key);
            else next.add(key);
            saveCols(next);
            return next;
        });
    };
    const toggleModal = (modal: string): void =>
        setModals((prev) => {
            const next = new Set(prev);
            if (next.has(modal)) next.delete(modal);
            else next.add(modal);
            return next;
        });
    const toggleCap = (cap: CapKey): void =>
        setCaps((prev) => {
            const next = new Set(prev);
            if (next.has(cap)) next.delete(cap);
            else next.add(cap);
            return next;
        });

    const visible = COLUMNS.filter(
        (column) =>
            cols.has(column.key) &&
            (column.key !== 'enable' || enableEnabled) &&
            (column.key !== 'account' || showAccount),
    );
    const canEnableAll = rows.some((row) => !row.enabled);
    const canDisableAll = rows.some((row) => row.enabled);
    const cell = (option: ModelSelectOption, key: ColKey): React.ReactNode => {
        switch (key) {
            case 'enable':
                if (!enableEnabled) return null;
                return (
                    <button
                        type="button"
                        role="switch"
                        aria-checked={option.enabled}
                        aria-label={`${option.modelId} 启用`}
                        disabled={saving}
                        onClick={(event) => {
                            event.stopPropagation();
                            void applyEnabled([option], !option.enabled);
                        }}
                        className={`relative inline-flex h-3.5 w-6 shrink-0 items-center rounded-full border transition-colors ${
                            option.enabled ? 'border-primary bg-primary/80' : 'border-border bg-muted'
                        }`}
                    >
                        <span
                            className={`inline-block size-2.5 rounded-full bg-card transition-transform ${
                                option.enabled ? 'translate-x-3' : 'translate-x-0.5'
                            }`}
                        />
                    </button>
                );
            case 'model':
                return (
                    <>
                        <div className="truncate font-medium">{option.modelName}</div>
                        <code className={`${SIZE_10_5} text-muted-foreground`}>{option.modelId}</code>
                    </>
                );
            case 'capability':
                return capabilityText(option.capabilities);
            case 'inputs':
                return (
                    <div className="space-y-0.5">
                        <div>入 {modalText(option.capabilities?.inputs)}</div>
                        <div className={`${SIZE_10} text-muted-foreground`}>出 {modalText(option.capabilities?.outputs)}</div>
                    </div>
                );
            case 'account':
                return <span className="font-mono">{accountKeyOf(option)}</span>;
            case 'context':
                return <span className="tabular-nums">{contextLabel(option.contextWindow)}</span>;
            case 'input':
                return (
                    <>
                        <span className="tabular-nums">{money(option.cost?.input)}</span>
                        {option.costSource === undefined ? null : (
                            <div className={`${SIZE_10} opacity-60`}>{COST_SOURCE_LABEL[option.costSource]}</div>
                        )}
                    </>
                );
            case 'output':
                return <span className="tabular-nums">{money(option.cost?.output)}</span>;
            case 'cacheRead':
                return <span className="tabular-nums">{money(option.cost?.cacheRead)}</span>;
            case 'cacheWrite':
                return <span className="tabular-nums">{money(option.cost?.cacheWrite)}</span>;
            case 'release':
                return option.capabilities?.releaseDate ?? '—';
            case 'updated':
                return option.capabilities?.lastUpdated ?? '—';
        }
    };

    return (
        <div className="min-w-0 space-y-2">
            <div className="flex items-center gap-2">
                <input
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                    placeholder="搜索模型 / 服务商"
                    className="h-8 min-w-0 flex-1 rounded-lg border border-border bg-card px-2 py-1 text-xs outline-none"
                />
                {/* 表列选择：标准下拉菜单 + 勾选（2026-12-15 u5）；勾选结果存 chrome（localStorage） */}
                <DropdownMenu>
                    <DropdownMenuTrigger
                        render={
                            <Button variant="outline" size="sm" title="选择显示哪些列" aria-label="选择显示哪些列">
                                <Columns3 className="size-3.5" />
                                列
                                <ChevronDown className="size-3" />
                            </Button>
                        }
                    />
                    <DropdownMenuContent align="end" className="w-40">
                        {/* `DropdownMenuLabel` 必须在 `DropdownMenuGroup` 里（docs/standards/design.md §9：不在就白屏） */}
                        <DropdownMenuGroup>
                            <DropdownMenuLabel>显示的列</DropdownMenuLabel>
                        </DropdownMenuGroup>
                        <DropdownMenuSeparator />
                        <DropdownMenuGroup>
                            {COLUMNS.filter(
                                (column) =>
                                    (column.key !== 'enable' || enableEnabled) &&
                                    (column.key !== 'account' || showAccount),
                            ).map((column) => (
                                <DropdownMenuCheckboxItem
                                    key={column.key}
                                    checked={cols.has(column.key)}
                                    disabled={column.fixed === true}
                                    onCheckedChange={() => toggleCol(column.key)}
                                >
                                    {column.label}
                                </DropdownMenuCheckboxItem>
                            ))}
                        </DropdownMenuGroup>
                    </DropdownMenuContent>
                </DropdownMenu>
                {extraActions}
            </div>
            {showAccount ? (
                <div className="flex flex-wrap items-center gap-1.5">
                    <span className={`${SIZE_11} text-muted-foreground`}>账号</span>
                    <button
                        type="button"
                        aria-pressed={account === ''}
                        onClick={() => setAccount('')}
                        className={`rounded-full border px-2 py-0.5 ${SIZE_11} ${
                            account === ''
                                ? 'border-ring bg-muted font-medium'
                                : 'border-border text-muted-foreground hover:bg-muted/60'
                        }`}
                    >
                        全部
                    </button>
                    {accounts.map((key) => (
                        <button
                            key={key}
                            type="button"
                            aria-pressed={account === key}
                            onClick={() => setAccount(key)}
                            className={`rounded-full border px-2 py-0.5 font-mono ${SIZE_11} ${
                                account === key
                                    ? 'border-ring bg-muted font-medium'
                                    : 'border-border text-muted-foreground hover:bg-muted/60'
                            }`}
                        >
                            {key}
                        </button>
                    ))}
                </div>
            ) : null}
            {modalOptions.length === 0 ? null : (
                <div className="flex flex-wrap items-center gap-1.5">
                    <span className={`${SIZE_11} text-muted-foreground`}>输入模态</span>
                    {modalOptions.map((modal) => (
                        <button
                            key={modal}
                            type="button"
                            aria-pressed={modals.has(modal)}
                            onClick={() => toggleModal(modal)}
                            className={`rounded-full border px-2 py-0.5 ${SIZE_11} ${
                                modals.has(modal)
                                    ? 'border-ring bg-muted font-medium'
                                    : 'border-border text-muted-foreground hover:bg-muted/60'
                            }`}
                        >
                            {modal}
                        </button>
                    ))}
                    {modals.size === 0 ? null : (
                        <button
                            type="button"
                            onClick={() => setModals(new Set())}
                            className={`rounded-full border border-border px-2 py-0.5 ${SIZE_11} text-muted-foreground hover:bg-muted/60`}
                        >
                            清除
                        </button>
                    )}
                </div>
            )}
            <div className="flex flex-wrap items-center gap-1.5">
                <span className={`${SIZE_11} text-muted-foreground`}>能力</span>
                {CAP_OPTIONS.map((cap) => (
                    <button
                        key={cap.key}
                        type="button"
                        aria-pressed={caps.has(cap.key)}
                        onClick={() => toggleCap(cap.key)}
                        className={`rounded-full border px-2 py-0.5 ${SIZE_11} ${
                            caps.has(cap.key)
                                ? 'border-ring bg-muted font-medium'
                                : 'border-border text-muted-foreground hover:bg-muted/60'
                        }`}
                    >
                        {cap.label}
                    </button>
                ))}
                {caps.size === 0 ? null : (
                    <button
                        type="button"
                        onClick={() => setCaps(new Set())}
                        className={`rounded-full border border-border px-2 py-0.5 ${SIZE_11} text-muted-foreground hover:bg-muted/60`}
                    >
                        清除
                    </button>
                )}
                {/* 查询选项：禁用的模型默认不显示（2026-12-20 用户），要看时点这个开关 */}
                <button
                    type="button"
                    aria-pressed={showDisabled}
                    onClick={() => setShowDisabled((value) => !value)}
                    className={`rounded-full border px-2 py-0.5 ${SIZE_11} ${
                        showDisabled
                            ? 'border-ring bg-muted font-medium'
                            : 'border-border text-muted-foreground hover:bg-muted/60'
                    }`}
                >
                    显示禁用模型
                </button>
                {showDisabled || disabledCount === 0 ? null : (
                    <span className={`${SIZE_11} text-muted-foreground`}>已隐藏 {disabledCount} 个未启用模型</span>
                )}
            </div>
            <div className={`flex flex-wrap items-center gap-2 ${SIZE_11}`}>
                <span className="text-muted-foreground">
                    共 {rows.length} 行 · 启用 {rows.filter((row) => row.enabled).length}
                </span>
                {enableEnabled ? (
                    <>
                        <button
                            type="button"
                            disabled={saving || !canEnableAll}
                            onClick={() => void applyEnabled(rows, true)}
                            className="rounded border border-border px-2 py-0.5 hover:bg-muted/60 disabled:opacity-40"
                        >
                            全部启用
                        </button>
                        <button
                            type="button"
                            disabled={saving || !canDisableAll}
                            onClick={() => void applyEnabled(rows, false)}
                            className="rounded border border-border px-2 py-0.5 hover:bg-muted/60 disabled:opacity-40"
                        >
                            全部禁用
                        </button>
                    </>
                ) : null}
                {saving ? <span className="text-muted-foreground">写入中…</span> : null}
                {error === undefined ? null : (
                    <span className={`${MAX_W_280} truncate text-destructive`} title={error}>
                        {error}
                    </span>
                )}
            </div>
            {/* 横向 / 纵向都在这层滚：`w-max min-w-full` 让列不挤压，宽了就出横向滚动条（不越出容器） */}
            {rows.length === 0 ? (
                <p className="py-2 text-xs text-muted-foreground">{emptyText}</p>
            ) : (
                <div className={`${maxHeightClass} min-w-0 overflow-auto rounded-lg border border-border`}>
                    <table className="w-max min-w-full text-left text-xs">
                        <thead className={`sticky top-0 bg-muted/80 ${SIZE_11} text-muted-foreground backdrop-blur`}>
                            <tr>
                                {visible.map((column) => (
                                    <th
                                        key={column.key}
                                        className={`whitespace-nowrap py-1.5 ${
                                            column.align === 'right' ? 'text-right' : 'text-left'
                                        } ${column.key === 'enable' || column.key === 'model' ? 'pl-2' : ''} ${
                                            column.key === 'updated' ? 'pr-2' : ''
                                        }`}
                                    >
                                        {column.sort === undefined ? (
                                            column.label
                                        ) : (
                                            <button
                                                type="button"
                                                onClick={() => toggleSort(column.sort!)}
                                                className="hover:text-foreground"
                                            >
                                                {column.label}
                                                {mark(column.sort)}
                                            </button>
                                        )}
                                    </th>
                                ))}
                            </tr>
                        </thead>
                        <tbody>
                            {rows.map((option) => (
                                <tr
                                    key={option.key}
                                    ref={option.key === current ? currentRowRef : undefined}
                                    {...(onPick === undefined ? {} : { onClick: () => onPick(option.key) })}
                                    className={`border-t border-border ${
                                        onPick === undefined ? '' : 'cursor-pointer hover:bg-muted/40'
                                    } ${option.key === current ? 'bg-muted' : ''} ${option.enabled ? '' : 'opacity-55'}`}
                                >
                                    {visible.map((column) => (
                                        <td
                                            key={column.key}
                                            className={`py-1 align-top ${
                                                column.align === 'right' ? 'text-right' : 'text-left'
                                            } ${column.key === 'enable' || column.key === 'model' ? 'pl-2' : ''} ${
                                                column.key === 'updated' ? 'pr-2' : ''
                                            } ${
                                                column.key === 'model' ? '' : `${SIZE_10_5} text-muted-foreground`
                                            }`}
                                        >
                                            {cell(option, column.key)}
                                        </td>
                                    ))}
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>
            )}
        </div>
    );
}
