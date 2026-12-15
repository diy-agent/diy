// A2uiRichView —— 对比实验用的「CopilotKit playground 风格」A2UI 渲染器。
//
// 为什么有它：官方 Basic Catalog 只有 18 个基础控件（lit web components，样式普通）；
// a2ui.open.bot（CopilotKit a2ui-playground）的观感来自 69 个 standardUI + 52 个自建富组件
// （Heading / DataTable / Callout / ComparisonTable / Quote / SegmentedControl …）。
// 这个文件用 **同一套 A2UI 1.0 消息** 做一份轻量复刻：
//   · 18 个 Basic Catalog 组件用 Tailwind + shadcn 语义色重画（更好看，也支持 playground 的 gap/size 参数）；
//   · 另加几个 playground 的富组件（Heading / Caption / Callout / Quote / DataTable /
//     ComparisonTable / SegmentedControl）。
// 它不接 CopilotKit 的 runtime / 包 —— 只验证「差距是不是在组件层」。
//
// 消费的消息与 A2uiBlock 相同（`parseA2uiMessages` 的 1.0 消息数组），
// 由 `A2uiBlock` 在 `useA2uiRenderStyle() === 'rich'` 时挂载（表面 tab「富组件」）。

import * as React from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import type { FenceAction } from './types';
import { Check, Circle, Cpu, Info, Search, Sparkles, Star } from 'lucide-react';
import { RichChart, RichHeatmap, RichSparkline } from './A2uiChart';

type Comp = Record<string, any>;

interface RenderCtx {
    components: Map<string, Comp>;
    data: any;
    setData: React.Dispatch<React.SetStateAction<any>>;
    surfaceId: string;
    onAction?: (action: FenceAction) => void;
}

const cn = (...parts: Array<string | false | undefined | null>): string => parts.filter(Boolean).join(' ');

// ── 数据模型 / 绑定 ──────────────────────────────────────────────

function getPath(data: any, path: string): any {
    if (path === '' || path === '/') return data;
    let cur = data;
    for (const seg of path.split('/').filter(Boolean)) {
        if (cur === null || cur === undefined) return undefined;
        cur = cur[seg];
    }
    return cur;
}

function bindingPathOf(value: any): string | undefined {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
    if (typeof value['@path'] === 'string') return value['@path'];
    if (typeof value.path === 'string') return value.path;
    return undefined;
}

/** 解析动态值：`{"@path": "/x"}`（相对路径按 basePath 拼）。 */
function resolveValue(value: any, data: any, basePath?: string): any {
    const path = bindingPathOf(value);
    if (path === undefined) return value;
    if (path.startsWith('/')) return getPath(data, path);
    return getPath(data, `${basePath ?? ''}/${path}`);
}

function setPath(data: any, path: string, value: any): any {
    if (path === '' || path === '/') {
        return value !== null && typeof value === 'object' && !Array.isArray(value) ? { ...data, ...value } : value;
    }
    const segs = path.split('/').filter(Boolean);
    const root = Array.isArray(data) ? [...data] : { ...(data ?? {}) };
    let cur: any = root;
    for (let i = 0; i < segs.length - 1; i++) {
        const key = segs[i]!;
        const child = cur[key];
        cur[key] = Array.isArray(child) ? [...child] : { ...(child ?? {}) };
        cur = cur[key];
    }
    cur[segs[segs.length - 1]!] = value;
    return root;
}

/** 把绑定值写回数据模型（没有绑定就忽略：只读展示件）。
 *
 * 相对路径按 basePath 解析 —— 和 resolveValue 同一套口径；列表模板里的输入控件必须带 basePath，
 * 否则写到数据模型根上的同名键去了。 */
function writeBound(ctx: RenderCtx, raw: any, value: unknown, basePath?: string): void {
    const path = bindingPathOf(raw);
    if (path === undefined) return;
    const full = path.startsWith('/') ? path : `${basePath ?? ''}/${path}`;
    ctx.setData((prev: any) => setPath(prev, full, value));
}

function buildSurface(messages: any[]): { components: Map<string, Comp>; data: any; surfaceId: string } {
    const components = new Map<string, Comp>();
    let data: any = {};
    let surfaceId = 's1';
    for (const message of messages) {
        if (message?.createSurface) {
            surfaceId = message.createSurface.surfaceId ?? surfaceId;
            for (const component of message.createSurface.components ?? []) components.set(component.id, component);
            if (message.createSurface.dataModel && typeof message.createSurface.dataModel === 'object') {
                data = { ...data, ...message.createSurface.dataModel };
            }
        }
        if (message?.updateComponents) {
            for (const component of message.updateComponents.components ?? []) components.set(component.id, component);
        }
        if (message?.updateDataModel) {
            const path = message.updateDataModel.path ?? '/';
            data =
                path === '/' &&
                message.updateDataModel.value !== null &&
                typeof message.updateDataModel.value === 'object' &&
                !Array.isArray(message.updateDataModel.value)
                    ? { ...data, ...message.updateDataModel.value }
                    : setPath(data, path, message.updateDataModel.value);
        }
    }
    return { components, data, surfaceId };
}

function fireAction(ctx: RenderCtx, _sourceId: string, spec: any, basePath?: string): void {
    if (ctx.onAction === undefined || spec === null || spec === undefined) return;
    const event = spec.event ?? spec;
    const name = typeof event?.name === 'string' ? event.name : undefined;
    if (name === undefined) return;
    const context: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(event.context ?? {})) {
        context[key] = resolveValue(value, ctx.data, basePath);
    }
    ctx.onAction({ name, context });
}

// ── 样式小工具 ──────────────────────────────────────────────────

const gapClass = (gap: unknown): string => {
    const n = typeof gap === 'number' ? gap : 2;
    if (n <= 0) return 'gap-0';
    if (n === 1) return 'gap-1';
    if (n === 2) return 'gap-2';
    if (n === 3) return 'gap-3';
    if (n >= 4) return 'gap-4';
    return 'gap-2';
};

const justifyClass = (value: unknown): string =>
    ({
        center: 'justify-center',
        end: 'justify-end',
        spaceBetween: 'justify-between',
        spaceAround: 'justify-around',
        spaceEvenly: 'justify-evenly',
        start: 'justify-start',
        stretch: 'justify-stretch',
    })[String(value ?? '')] ?? 'justify-start';

const alignClass = (value: unknown): string =>
    ({ center: 'items-center', end: 'items-end', start: 'items-start', stretch: 'items-stretch' })[
        String(value ?? '')
    ] ?? 'items-stretch';

const growStyle = (comp: Comp): React.CSSProperties | undefined =>
    typeof comp.weight === 'number' ? { flexGrow: comp.weight } : undefined;

function IconOf({ name, className }: { name: string; className?: string }) {
    const icons: Record<string, React.ComponentType<{ className?: string }>> = {
        check: Check,
        star: Star,
        warning: Info,
        info: Info,
        cpu: Cpu,
        sparkles: Sparkles,
        search: Search,
    };
    const Icon = icons[name.toLowerCase()] ?? Circle;
    return <Icon className={className} />;
}

function MdText({ text }: { text: string }) {
    return (
        <div className="text-sm leading-relaxed [&_a]:underline [&_code]:rounded-sm [&_code]:bg-muted [&_code]:px-1 [&_code]:font-mono [&_code]:text-xs [&_h1]:text-base [&_h1]:font-semibold [&_h2]:text-sm [&_h2]:font-semibold [&_h3]:font-semibold [&_li]:my-0.5 [&_ol]:my-1 [&_ol]:list-decimal [&_ol]:pl-5 [&_p]:my-0.5 [&_ul]:my-1 [&_ul]:list-disc [&_ul]:pl-5">
            <ReactMarkdown remarkPlugins={[remarkGfm]}>{text}</ReactMarkdown>
        </div>
    );
}

// ── 有状态的子组件 ──────────────────────────────────────────────

function TabsNode({ comp, ctx, basePath, depth }: { comp: Comp; ctx: RenderCtx; basePath?: string; depth: number }) {
    const tabs = (comp.tabs ?? []) as Array<{ title?: string; child?: string }>;
    const [active, setActive] = React.useState(0);
    const current = tabs[Math.min(active, Math.max(tabs.length - 1, 0))];
    return (
        <div>
            <div className="flex gap-1 border-b border-border">
                {tabs.map((tab, index) => (
                    <button
                        key={index}
                        type="button"
                        onClick={() => setActive(index)}
                        className={cn(
                            '-mb-px border-b-2 px-2.5 py-1.5 text-xs transition-colors',
                            index === active
                                ? 'border-primary font-medium text-foreground'
                                : 'border-transparent text-muted-foreground hover:text-foreground',
                        )}
                    >
                        {tab.title ?? `Tab ${index + 1}`}
                    </button>
                ))}
            </div>
            <div className="pt-2">
                {current?.child ? (
                    <RichNode id={current.child} ctx={ctx} basePath={basePath} depth={depth + 1} />
                ) : null}
            </div>
        </div>
    );
}

function ModalNode({ comp, ctx, basePath, depth }: { comp: Comp; ctx: RenderCtx; basePath?: string; depth: number }) {
    const [open, setOpen] = React.useState(false);
    return (
        <>
            <div className="inline-block cursor-pointer" onClick={() => setOpen(true)}>
                <RichNode id={comp.trigger} ctx={ctx} basePath={basePath} depth={depth + 1} />
            </div>
            {open && (
                <div
                    className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
                    onClick={() => setOpen(false)}
                >
                    <div
                        className="max-h-screen w-full max-w-lg overflow-auto rounded-xl border border-border bg-card p-4 shadow-xl"
                        onClick={(event) => event.stopPropagation()}
                    >
                        <div className="mb-2 flex justify-end">
                            <button
                                type="button"
                                className="text-xs text-muted-foreground hover:text-foreground"
                                onClick={() => setOpen(false)}
                            >
                                关闭
                            </button>
                        </div>
                        <RichNode id={comp.content} ctx={ctx} basePath={basePath} depth={depth + 1} />
                    </div>
                </div>
            )}
        </>
    );
}

function DataTableNode({ comp, ctx }: { comp: Comp; ctx: RenderCtx }) {
    // columns 容忍简写：字符串 = 列名（key 与 label 同名）
    const columns = ((resolveValue(comp.columns, ctx.data) ?? []) as Array<string | { key: string; label?: string }>).map(
        (column) => (typeof column === 'string' ? { key: column } : column),
    );
    const rows = (resolveValue(comp.rows, ctx.data) ?? []) as Array<Record<string, unknown>>;
    const [query, setQuery] = React.useState('');
    const filtered =
        comp.searchable === true && query.trim() !== ''
            ? rows.filter((row) =>
                  columns.some((column) =>
                      String(row[column.key] ?? '')
                          .toLowerCase()
                          .includes(query.toLowerCase()),
                  ),
              )
            : rows;
    const pageSize = typeof comp.pageSize === 'number' ? comp.pageSize : filtered.length;
    return (
        <div className="overflow-hidden rounded-lg border border-border">
            {comp.title !== undefined && (
                <div className="border-b border-border bg-muted/40 px-3 py-1.5 text-xs font-medium">
                    {String(resolveValue(comp.title, ctx.data) ?? '')}
                </div>
            )}
            {comp.searchable === true && (
                <div className="border-b border-border px-3 py-1.5">
                    <input
                        value={query}
                        onChange={(event) => setQuery(event.target.value)}
                        placeholder="Search rows"
                        className="h-7 w-full rounded-md border border-input bg-background px-2 text-xs text-foreground outline-none focus:ring-1 focus:ring-ring"
                    />
                </div>
            )}
            <div className="overflow-x-auto">
                <table className="w-full text-left text-xs whitespace-nowrap">
                    <thead className="bg-muted/50 text-muted-foreground">
                        <tr>
                            {columns.map((column) => (
                                <th key={column.key} className="px-3 py-1.5 font-medium">
                                    {column.label ?? column.key}
                                </th>
                            ))}
                        </tr>
                    </thead>
                    <tbody>
                        {filtered.slice(0, pageSize).map((row, index) => (
                            <tr key={index} className="border-t border-border">
                                {columns.map((column) => (
                                    <td key={column.key} className="px-3 py-1.5">
                                        {String(row[column.key] ?? '')}
                                    </td>
                                ))}
                            </tr>
                        ))}
                    </tbody>
                </table>
            </div>
        </div>
    );
}

function ComparisonTableNode({ comp, ctx }: { comp: Comp; ctx: RenderCtx }) {
    const options = (resolveValue(comp.options, ctx.data) ?? []) as string[];
    const rows = (resolveValue(comp.rows, ctx.data) ?? []) as Array<{ feature?: string; values?: string[] }>;
    const highlight = typeof comp.highlight === 'number' ? comp.highlight : -1;
    return (
        <div className="overflow-x-auto rounded-lg border border-border">
            {comp.title !== undefined && (
                <div className="border-b border-border bg-muted/40 px-3 py-1.5 text-xs font-medium">
                    {String(resolveValue(comp.title, ctx.data) ?? '')}
                </div>
            )}
            <table className="w-full text-left text-xs whitespace-nowrap">
                <thead className="bg-muted/30">
                    <tr>
                        <th className="px-3 py-1.5 text-muted-foreground">Feature</th>
                        {options.map((option, index) => (
                            <th
                                key={index}
                                className={cn(
                                    'px-3 py-1.5 font-medium',
                                    index === highlight && 'bg-primary/10 text-foreground',
                                )}
                            >
                                {option}
                            </th>
                        ))}
                    </tr>
                </thead>
                <tbody>
                    {rows.map((row, rowIndex) => (
                        <tr key={rowIndex} className="border-t border-border align-top">
                            <td className="px-3 py-1.5 font-medium">{row.feature ?? ''}</td>
                            {(row.values ?? []).map((value, colIndex) => (
                                <td
                                    key={colIndex}
                                    className={cn(
                                        'px-3 py-1.5 text-muted-foreground',
                                        colIndex === highlight && 'bg-primary/5 text-foreground',
                                    )}
                                >
                                    {value}
                                </td>
                            ))}
                        </tr>
                    ))}
                </tbody>
            </table>
        </div>
    );
}

// ── 节点渲染 ────────────────────────────────────────────────────

/** 组件树最大深度：模型写错 id 互引（自环 / 环）时不能把整页栈溢出搞崩 */
const MAX_DEPTH = 50;

function renderChildren(ids: any, ctx: RenderCtx, basePath: string | undefined, depth: number): React.ReactNode {
    if (Array.isArray(ids)) {
        return ids.map((item, index) => {
            const id = typeof item === 'string' ? item : item?.componentId;
            return id === undefined ? null : (
                <RichNode key={`${String(id)}-${index}`} id={String(id)} ctx={ctx} basePath={basePath} depth={depth + 1} />
            );
        });
    }
    if (
        ids !== null &&
        typeof ids === 'object' &&
        typeof ids.componentId === 'string' &&
        typeof ids.path === 'string'
    ) {
        const list = resolveValue({ '@path': ids.path }, ctx.data, basePath);
        if (Array.isArray(list)) {
            return list.map((_, index) => (
                <RichNode
                    key={index}
                    id={ids.componentId}
                    ctx={ctx}
                    basePath={`${ids.path.startsWith('/') ? '' : `${basePath ?? ''}/`}${ids.path}/${index}`}
                    depth={depth + 1}
                />
            ));
        }
    }
    return null;
}

export function RichNode({
    id,
    ctx,
    basePath,
    depth = 0,
}: {
    id: string;
    ctx: RenderCtx;
    basePath?: string;
    depth?: number;
}): React.ReactElement | null {
    const comp = ctx.components.get(id);
    if (comp === undefined) return null;
    if (depth > MAX_DEPTH) {
        return <div className="text-xs text-destructive">富组件嵌套过深（可能有循环引用）：{id}</div>;
    }
    const val = (raw: any): any => resolveValue(raw, ctx.data, basePath);
    const type = String(comp.component ?? '');

    switch (type) {
        case 'Column':
            return (
                <div
                    style={growStyle(comp)}
                    className={cn(
                        'flex min-w-0 flex-col',
                        gapClass(comp.gap),
                        justifyClass(comp.justify),
                        alignClass(comp.align),
                    )}
                >
                    {renderChildren(comp.children, ctx, basePath, depth)}
                </div>
            );
        case 'Row':
            return (
                <div
                    style={growStyle(comp)}
                    className={cn(
                        'flex min-w-0 flex-row',
                        gapClass(comp.gap),
                        justifyClass(comp.justify),
                        comp.align === undefined ? 'items-center' : alignClass(comp.align),
                    )}
                >
                    {renderChildren(comp.children, ctx, basePath, depth)}
                </div>
            );
        case 'List':
            return (
                <div
                    style={growStyle(comp)}
                    className={cn(
                        'flex min-w-0',
                        comp.direction === 'horizontal' ? 'flex-row' : 'flex-col',
                        gapClass(1),
                    )}
                >
                    {renderChildren(comp.children, ctx, basePath, depth)}
                </div>
            );
        case 'Card': {
            const body =
                comp.children !== undefined ? (
                    renderChildren(comp.children, ctx, basePath, depth)
                ) : comp.child !== undefined ? (
                    <RichNode id={comp.child} ctx={ctx} basePath={basePath} depth={depth + 1} />
                ) : null;
            return (
                <div
                    style={growStyle(comp)}
                    className={cn(
                        'rounded-xl border border-border bg-card p-3 shadow-sm',
                        comp.variant === 'outline' && 'shadow-none',
                    )}
                >
                    {body}
                </div>
            );
        }
        case 'Heading':
            return (
                <div className="mb-1">
                    {comp.eyebrow !== undefined && (
                        <div className="text-xs font-medium tracking-wide text-muted-foreground uppercase">
                            {String(val(comp.eyebrow) ?? '')}
                        </div>
                    )}
                    <div className="text-lg font-semibold">{String(val(comp.text) ?? '')}</div>
                    {comp.subtitle !== undefined && (
                        <div className="text-xs text-muted-foreground">{String(val(comp.subtitle) ?? '')}</div>
                    )}
                </div>
            );
        case 'Caption':
            return <div className="text-xs text-muted-foreground">{String(val(comp.text) ?? '')}</div>;
        case 'Text': {
            const text = String(val(comp.text) ?? '');
            if (comp.variant === 'caption') return <div className="text-xs text-muted-foreground">{text}</div>;
            return (
                <div style={growStyle(comp)}>
                    <MdText text={text} />
                </div>
            );
        }
        case 'Divider':
            return comp.axis === 'vertical' ? (
                <div className="mx-1 w-px self-stretch bg-border" />
            ) : (
                <hr className="my-1 border-border" />
            );
        case 'Button': {
            const variant = String(comp.variant ?? 'default');
            const style =
                variant === 'primary'
                    ? 'bg-primary text-primary-foreground hover:bg-primary/90'
                    : variant === 'borderless'
                      ? 'text-primary hover:underline'
                      : 'border border-border bg-background text-foreground hover:bg-muted';
            const label = comp.label !== undefined ? String(val(comp.label) ?? '') : undefined;
            return (
                <button
                    type="button"
                    style={growStyle(comp)}
                    className={cn(
                        'inline-flex shrink-0 items-center justify-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors',
                        style,
                    )}
                    onClick={() => fireAction(ctx, id, comp.onClick ?? comp.action, basePath)}
                >
                    {comp.icon !== undefined && <IconOf name={String(val(comp.icon) ?? '')} className="size-3.5" />}
                    {label !== undefined ? (
                        label
                    ) : comp.child !== undefined ? (
                        <RichNode id={comp.child} ctx={ctx} basePath={basePath} depth={depth + 1} />
                    ) : null}
                </button>
            );
        }
        case 'TextField': {
            const value = val(comp.value);
            const variant = String(comp.variant ?? 'shortText');
            const text = value === undefined || value === null ? '' : String(value);
            const placeholder = comp.placeholder === undefined ? undefined : String(val(comp.placeholder) ?? '');
            const fieldClass =
                'w-full min-w-0 rounded-md border border-input bg-background px-2 text-sm text-foreground outline-none placeholder:text-muted-foreground focus:ring-1 focus:ring-ring';
            return (
                <label className="flex min-w-0 flex-1 flex-col gap-1 text-xs text-muted-foreground">
                    {comp.label !== undefined && <span>{String(val(comp.label) ?? '')}</span>}
                    {variant === 'longText' ? (
                        <textarea
                            className={`${fieldClass} h-20 py-1.5`}
                            value={text}
                            placeholder={placeholder}
                            onChange={(event) => writeBound(ctx, comp.value, event.target.value, basePath)}
                        />
                    ) : (
                        <input
                            className={`${fieldClass} h-8`}
                            type={variant === 'obscured' ? 'password' : variant === 'number' ? 'number' : 'text'}
                            value={text}
                            placeholder={placeholder}
                            onChange={(event) => writeBound(ctx, comp.value, event.target.value, basePath)}
                        />
                    )}
                </label>
            );
        }
        case 'CheckBox': {
            const checked = Boolean(val(comp.value));
            return (
                <label className="inline-flex items-center gap-2 text-sm">
                    <input
                        type="checkbox"
                        className="size-3.5 accent-primary"
                        checked={checked}
                        onChange={(event) => writeBound(ctx, comp.value, event.target.checked, basePath)}
                    />
                    {comp.label !== undefined && <span>{String(val(comp.label) ?? '')}</span>}
                </label>
            );
        }
        case 'Slider': {
            const min = typeof comp.min === 'number' ? comp.min : 0;
            const max = typeof comp.max === 'number' ? comp.max : 100;
            const raw = Number(val(comp.value) ?? min);
            const value = Number.isFinite(raw) ? raw : min;
            return (
                <label className="flex flex-col gap-1 text-xs text-muted-foreground">
                    <span className="flex items-center justify-between gap-2">
                        <span>{String(val(comp.label) ?? '')}</span>
                        <span>{value}</span>
                    </span>
                    <input
                        type="range"
                        min={min}
                        max={max}
                        value={value}
                        className="accent-primary"
                        onChange={(event) => writeBound(ctx, comp.value, Number(event.target.value), basePath)}
                    />
                </label>
            );
        }
        case 'ChoicePicker': {
            // options 容忍简写：字符串 = { label, value }
            const rawOptions = (val(comp.options) ?? []) as Array<string | { label?: string; value?: string }>;
            const options = rawOptions.map((option) =>
                typeof option === 'string' ? { label: option, value: option } : option,
            );
            const current = val(comp.value);
            const selected = Array.isArray(current)
                ? current.map(String)
                : current === undefined || current === null || current === ''
                  ? []
                  : [String(current)];
            const multiple = comp.variant === 'multipleSelection';
            return (
                <div className="flex flex-col gap-1">
                    {comp.label !== undefined && (
                        <span className="text-xs text-muted-foreground">{String(val(comp.label) ?? '')}</span>
                    )}
                    <div className="flex flex-wrap gap-1.5">
                        {options.map((option, index) => {
                            const key = String(option.value ?? index);
                            const on = selected.includes(key);
                            return (
                                <button
                                    key={key}
                                    type="button"
                                    onClick={() => {
                                        const next = multiple
                                            ? on
                                                ? selected.filter((item) => item !== key)
                                                : [...selected, key]
                                            : [key];
                                        writeBound(ctx, comp.value, next, basePath);
                                    }}
                                    className={cn(
                                        'rounded-full border px-2.5 py-1 text-xs transition-colors',
                                        on
                                            ? 'border-primary bg-primary text-primary-foreground'
                                            : 'border-border bg-background text-muted-foreground hover:bg-muted',
                                    )}
                                >
                                    {String(option.label ?? key)}
                                </button>
                            );
                        })}
                    </div>
                </div>
            );
        }
        case 'SegmentedControl': {
            const options = (val(comp.options) ?? []) as string[];
            const current = String(val(comp.value) ?? '');
            return (
                <div className="flex flex-col gap-1">
                    {comp.label !== undefined && (
                        <span className="text-xs text-muted-foreground">{String(val(comp.label) ?? '')}</span>
                    )}
                    <div className="inline-flex w-fit flex-wrap gap-1 rounded-lg bg-muted p-1">
                        {options.map((option) => (
                            <button
                                key={option}
                                type="button"
                                onClick={() => writeBound(ctx, comp.value, option, basePath)}
                                className={cn(
                                    'rounded-md px-2.5 py-1 text-xs transition-colors',
                                    option === current
                                        ? 'bg-background font-medium text-foreground shadow-sm'
                                        : 'text-muted-foreground hover:text-foreground',
                                )}
                            >
                                {option}
                            </button>
                        ))}
                    </div>
                </div>
            );
        }
        case 'Callout':
            return (
                <div className="flex gap-2.5 rounded-lg border border-border bg-muted/30 p-3">
                    <IconOf name={String(val(comp.icon) ?? 'info')} className="mt-0.5 size-4 shrink-0 text-primary" />
                    <div className="min-w-0">
                        {comp.title !== undefined && (
                            <div className="text-sm font-semibold">{String(val(comp.title) ?? '')}</div>
                        )}
                        {comp.text !== undefined && (
                            <div className="text-xs leading-relaxed text-muted-foreground">
                                {String(val(comp.text) ?? '')}
                            </div>
                        )}
                    </div>
                </div>
            );
        case 'Quote':
            return (
                <blockquote className="border-l-2 border-primary/60 pl-3">
                    <div className="text-sm leading-relaxed italic">{String(val(comp.text) ?? '')}</div>
                    {comp.author !== undefined && (
                        <div className="mt-1 text-xs text-muted-foreground">
                            {String(val(comp.author) ?? '')}
                            {comp.role === undefined ? '' : ` · ${String(val(comp.role) ?? '')}`}
                        </div>
                    )}
                </blockquote>
            );
        case 'Chart':
            return (
                <RichChart
                    comp={{
                        ...comp,
                        data: val(comp.data),
                        ...(comp.title === undefined ? {} : { title: val(comp.title) }),
                        ...(comp.xKey === undefined ? {} : { xKey: val(comp.xKey) }),
                    }}
                />
            );
        case 'Sparkline':
            return (
                <RichSparkline
                    comp={{
                        ...comp,
                        values: val(comp.values),
                        ...(comp.label === undefined ? {} : { label: val(comp.label) }),
                        ...(comp.value === undefined ? {} : { value: val(comp.value) }),
                        ...(comp.delta === undefined ? {} : { delta: val(comp.delta) }),
                    }}
                />
            );
        case 'Heatmap':
            return (
                <RichHeatmap
                    comp={{
                        ...comp,
                        data: val(comp.data),
                        ...(comp.title === undefined ? {} : { title: val(comp.title) }),
                    }}
                />
            );
        case 'DataTable':
            return <DataTableNode comp={comp} ctx={ctx} />;
        case 'ComparisonTable':
            return <ComparisonTableNode comp={comp} ctx={ctx} />;
        case 'Tabs':
            return <TabsNode comp={comp} ctx={ctx} basePath={basePath} depth={depth} />;
        case 'Modal':
            return <ModalNode comp={comp} ctx={ctx} basePath={basePath} depth={depth} />;
        case 'Icon':
            return (
                <span style={growStyle(comp)} className="inline-flex items-center">
                    <IconOf name={String(val(comp.name) ?? '')} className="size-4" />
                </span>
            );
        case 'Image':
            return (
                <img
                    src={String(val(comp.url) ?? '')}
                    alt={String(val(comp.description) ?? '')}
                    className="max-h-64 max-w-full rounded-md border border-border"
                />
            );
        case 'Video':
            return (
                <video
                    src={String(val(comp.url) ?? '')}
                    poster={comp.posterUrl === undefined ? undefined : String(val(comp.posterUrl) ?? '')}
                    controls
                    className="max-h-64 max-w-full rounded-md border border-border"
                />
            );
        case 'AudioPlayer':
            return <audio src={String(val(comp.url) ?? '')} controls className="w-full" />;
        case 'DateTimeInput': {
            const value = val(comp.value);
            const type =
                comp.enableTime === true && comp.enableDate === false
                    ? 'time'
                    : comp.enableTime === true
                      ? 'datetime-local'
                      : 'date';
            return (
                <label className="flex min-w-0 flex-col gap-1 text-xs text-muted-foreground">
                    {comp.label !== undefined && <span>{String(val(comp.label) ?? '')}</span>}
                    <input
                        type={type}
                        className="h-8 w-fit min-w-0 rounded-md border border-input bg-background px-2 text-sm text-foreground outline-none focus:ring-1 focus:ring-ring"
                        value={value === undefined || value === null ? '' : String(value)}
                        onChange={(event) => writeBound(ctx, comp.value, event.target.value, basePath)}
                    />
                </label>
            );
        }
        default:
            return (
                <div className="text-xs text-destructive">
                    富组件未覆盖：{type}（{id}）
                </div>
            );
    }
}

export function RichA2uiView({
    messages,
    onAction,
    fallback,
}: {
    messages: any[];
    onAction?: (action: FenceAction) => void;
    fallback?: React.ReactNode;
}) {
    const surface = React.useMemo(() => buildSurface(messages), [messages]);
    const [data, setData] = React.useState<any>(surface.data);
    React.useEffect(() => {
        setData(surface.data);
    }, [surface]);

    if (surface.components.size === 0) return <>{fallback}</>;

    const rootId = surface.components.has('root') ? 'root' : (surface.components.keys().next().value as string);
    const ctx: RenderCtx = {
        components: surface.components,
        data,
        setData,
        surfaceId: surface.surfaceId,
        ...(onAction === undefined ? {} : { onAction }),
    };

    return (
        <div
            className="a2ui-surface a2ui-scope my-2 rounded-lg border border-border bg-card p-3 text-sm text-card-foreground"
            data-slot="a2ui-block"
            data-style="rich"
        >
            <RichNode id={rootId} ctx={ctx} />
        </div>
    );
}
