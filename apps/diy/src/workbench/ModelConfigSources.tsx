// ModelConfigSources.tsx —— 模型配置页左栏的「数据源」区：
//   · 每个来源一行（id / 类型 / 采纳的 provider 数 / 状态），可展开看故障与 provider 树；
//   · provider 树：每 provider 一行（id + name + 模型数 + 故障标记），展开按需拉它的原始 JSON 细节
//     （`models.sourceProvider` 单个读，不把 models.dev 那种几 MB 的整份文件塞回包）；
//   · 状态错误用 `text-destructive` 显示（不静默吞）；provider 的 JSON 细节不是一整坨文本：
//     结构化的 provider 字段 + 可再展开的模型清单。

import {
    modelConfig,
    type ModelConfigSnapshot,
    type ModelConfigSourceProvider,
    type ModelConfigSourceView,
} from '@diy-agent/entity-chat';
import { Button, Collapsible, CollapsibleContent, CollapsibleTrigger, Input } from '@diy-agent/ui-shadcn';
import { ChevronRight } from 'lucide-react';
import * as React from 'react';

function messageOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

export function SourcesPanel({
    snapshot,
    busy,
    onRun,
}: {
    snapshot: ModelConfigSnapshot;
    busy: boolean;
    onRun: (action: () => Promise<ModelConfigSnapshot>) => Promise<boolean>;
}) {
    const sources = snapshot.sources;
    const problemCount = sources.filter((source) => source.state === 'error').length;
    const [open, setOpen] = React.useState(false);
    const [adding, setAdding] = React.useState(false);
    return (
        <div className="mt-3 border-t border-border pt-2">
            <Collapsible open={open} onOpenChange={setOpen}>
                <CollapsibleTrigger className="group/sources flex w-full items-center gap-2 rounded-md px-1.5 py-1.5 text-xs text-muted-foreground transition-colors hover:bg-muted/40 hover:text-foreground">
                    <ChevronRight className="size-3.5 transition-transform duration-150 group-aria-expanded/sources:rotate-90" />
                    <span>数据源</span>
                    <span className="h-px flex-1 bg-border" />
                    {problemCount > 0 ? <span className="text-destructive">{problemCount} 故障</span> : null}
                    <span className="tabular-nums">{sources.length}</span>
                </CollapsibleTrigger>
                <CollapsibleContent className="space-y-1 pt-1">
                    {sources.map((source) => (
                        <SourceNode key={source.id} source={source} busy={busy} onRun={onRun} />
                    ))}
                    {adding ? (
                        <AddSourceForm busy={busy} onRun={onRun} onDone={() => setAdding(false)} />
                    ) : (
                        <Button
                            type="button"
                            variant="ghost"
                            size="xs"
                            className="w-full text-muted-foreground"
                            onClick={() => setAdding(true)}
                        >
                            ＋ 添加来源
                        </Button>
                    )}
                </CollapsibleContent>
            </Collapsible>
        </div>
    );
}

function sourceKindLabel(source: ModelConfigSourceView): string {
    if (source.builtin) return '内置';
    if (source.url !== undefined) return 'URL';
    return '文件';
}

function SourceNode({
    source,
    busy,
    onRun,
}: {
    source: ModelConfigSourceView;
    busy: boolean;
    onRun: (action: () => Promise<ModelConfigSnapshot>) => Promise<boolean>;
}) {
    const [open, setOpen] = React.useState(false);
    const stateLabel = source.state === 'error' ? '错误' : source.state === 'disabled' ? '已禁用' : '正常';
    return (
        <Collapsible open={open} onOpenChange={setOpen} className="rounded-md border border-border bg-card">
            <div className="flex items-center gap-1 pr-1">
                <CollapsibleTrigger className="group/src flex min-w-0 flex-1 items-center gap-1.5 px-2 py-1.5 text-left text-xs">
                    <ChevronRight className="size-3.5 shrink-0 text-muted-foreground transition-transform duration-150 group-aria-expanded/src:rotate-90" />
                    <span className="truncate font-mono text-foreground">{source.id}</span>
                    <span className="shrink-0 text-muted-foreground">{sourceKindLabel(source)}</span>
                    <span className="ml-auto shrink-0 tabular-nums text-muted-foreground">{source.providerCount} 家</span>
                    <span
                        className={
                            source.state === 'error' ? 'shrink-0 text-destructive' : 'shrink-0 text-muted-foreground'
                        }
                    >
                        {stateLabel}
                    </span>
                </CollapsibleTrigger>
                <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    disabled={busy}
                    className="text-muted-foreground"
                    onClick={() => void onRun(() => modelConfig.saveSource({ id: source.id, enabled: !source.enabled }))}
                >
                    {source.enabled ? '禁用' : '启用'}
                </Button>
                {source.builtin ? null : (
                    <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        disabled={busy}
                        className="text-muted-foreground hover:text-destructive"
                        onClick={() => void onRun(() => modelConfig.removeSource(source.id))}
                    >
                        删除
                    </Button>
                )}
            </div>
            <CollapsibleContent className="space-y-1 border-t border-border px-2 py-1.5">
                {source.url !== undefined || source.file !== undefined ? (
                    <p className="break-all font-mono text-xs text-muted-foreground">{source.url ?? source.file}</p>
                ) : null}
                {source.issues.map((issue, index) => (
                    <p
                        key={`${issue.providerId ?? 'source'}-${String(index)}`}
                        className="text-xs leading-relaxed text-destructive"
                    >
                        {issue.providerId === undefined ? '' : `${issue.providerId}：`}
                        {issue.message}
                    </p>
                ))}
                {source.providers.length === 0 ? (
                    <p className="text-xs text-muted-foreground">（没有 provider）</p>
                ) : (
                    <div className="space-y-0.5">
                        {source.providers.map((provider) => (
                            <SourceProviderNode key={provider.providerId} source={source} provider={provider} />
                        ))}
                    </div>
                )}
            </CollapsibleContent>
        </Collapsible>
    );
}

/** provider 树的一个节点：一行（id + 名称 + 模型数 + 故障标记），展开按需拉该 provider 的原始 JSON */
function SourceProviderNode({
    source,
    provider,
}: {
    source: ModelConfigSourceView;
    provider: ModelConfigSourceProvider;
}) {
    const [open, setOpen] = React.useState(false);
    const [detail, setDetail] = React.useState<{
        state: 'idle' | 'loading' | 'done' | 'error';
        value?: unknown;
        error?: string;
    }>({ state: 'idle' });
    const onOpenChange = (next: boolean): void => {
        setOpen(next);
        if (!next || detail.state !== 'idle') return;
        setDetail({ state: 'loading' });
        modelConfig.sourceProvider(source.id, provider.providerId).then(
            (value) => setDetail({ state: 'done', value }),
            (cause: unknown) => setDetail({ state: 'error', error: messageOf(cause) }),
        );
    };
    const fault = provider.state !== 'adopted';
    return (
        <Collapsible open={open} onOpenChange={onOpenChange}>
            <CollapsibleTrigger className="group/sp flex w-full min-w-0 items-center gap-1.5 rounded-md px-1 py-1 text-left text-xs hover:bg-muted/40">
                <ChevronRight className="size-3 shrink-0 text-muted-foreground transition-transform duration-150 group-aria-expanded/sp:rotate-90" />
                <span className={`truncate font-mono ${fault ? 'text-destructive' : 'text-foreground'}`}>
                    {provider.providerId}
                </span>
                {provider.name === undefined ? null : (
                    <span className="truncate text-muted-foreground">{provider.name}</span>
                )}
                <span className="ml-auto shrink-0 tabular-nums text-muted-foreground">{provider.modelCount} 模型</span>
                {fault ? (
                    <span className="shrink-0 text-destructive">
                        {provider.state === 'duplicate' ? '同名' : '字段错'}
                    </span>
                ) : null}
            </CollapsibleTrigger>
            <CollapsibleContent className="space-y-1 pb-1 pl-5 pr-1">
                {provider.issue === undefined ? null : (
                    <p className="text-xs leading-relaxed text-destructive">{provider.issue}</p>
                )}
                {detail.state === 'loading' ? <p className="text-xs text-muted-foreground">正在读取 JSON …</p> : null}
                {detail.state === 'error' ? (
                    <p className="text-xs text-destructive">读不到这个 provider：{detail.error}</p>
                ) : null}
                {detail.state === 'done' ? <ProviderJsonDetail value={detail.value} /> : null}
            </CollapsibleContent>
        </Collapsible>
    );
}

/** 一个 provider 的 JSON 细节（结构化展示 + 可再展开的模型清单） */
function ProviderJsonDetail({ value }: { value: unknown }) {
    const modelRows = modelRowsOf(value);
    const [modelsOpen, setModelsOpen] = React.useState(false);
    return (
        <div className="space-y-1">
            <pre className="max-h-64 overflow-auto rounded-md bg-muted p-2 font-mono text-xs text-foreground">
                {JSON.stringify(value, null, 2)}
            </pre>
            {modelRows.length === 0 ? null : (
                <Collapsible open={modelsOpen} onOpenChange={setModelsOpen}>
                    <CollapsibleTrigger className="group/models flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground">
                        <ChevronRight className="size-3 transition-transform duration-150 group-aria-expanded/models:rotate-90" />
                        <span>模型（{modelRows.length}）</span>
                    </CollapsibleTrigger>
                    <CollapsibleContent>
                        <ul className="mt-1 max-h-48 space-y-0.5 overflow-auto">
                            {modelRows.map((model) => (
                                <li key={model.id} className="flex items-baseline gap-2 text-xs">
                                    <span className="font-mono text-foreground">{model.id}</span>
                                    {model.name === undefined ? null : (
                                        <span className="truncate text-muted-foreground">{model.name}</span>
                                    )}
                                </li>
                            ))}
                        </ul>
                    </CollapsibleContent>
                </Collapsible>
            )}
        </div>
    );
}

function modelRowsOf(value: unknown): Array<{ id: string; name?: string }> {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return [];
    const models = (value as Record<string, unknown>)['models'];
    if (typeof models !== 'object' || models === null || Array.isArray(models)) return [];
    return Object.entries(models as Record<string, unknown>).map(([id, raw]) => {
        const name =
            typeof raw === 'object' && raw !== null && typeof (raw as Record<string, unknown>)['name'] === 'string'
                ? ((raw as Record<string, unknown>)['name'] as string)
                : undefined;
        return { id, ...(name === undefined ? {} : { name }) };
    });
}

function AddSourceForm({
    busy,
    onRun,
    onDone,
}: {
    busy: boolean;
    onRun: (action: () => Promise<ModelConfigSnapshot>) => Promise<boolean>;
    onDone: () => void;
}) {
    const [id, setId] = React.useState('');
    const [url, setUrl] = React.useState('');
    const [file, setFile] = React.useState('');
    const [hint, setHint] = React.useState<string | undefined>(undefined);
    const submit = (): void => {
        const trimmedId = id.trim();
        const trimmedUrl = url.trim();
        const trimmedFile = file.trim();
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(trimmedId)) {
            setHint('id 要字母数字开头，只含字母数字 + . _ -');
            return;
        }
        if (trimmedUrl === '' && trimmedFile === '') {
            setHint('给一个 URL 或本地文件路径（二选一）');
            return;
        }
        if (trimmedUrl !== '' && trimmedFile !== '') {
            setHint('URL 与本地文件路径只能填一个');
            return;
        }
        setHint(undefined);
        void onRun(() =>
            modelConfig.saveSource({
                id: trimmedId,
                ...(trimmedUrl === '' ? { file: trimmedFile } : { url: trimmedUrl }),
            }),
        ).then((ok) => {
            if (!ok) return;
            setId('');
            setUrl('');
            setFile('');
            onDone();
        });
    };
    return (
        <div className="space-y-1.5 rounded-md border border-border bg-card p-2">
            <p className="text-xs leading-relaxed text-muted-foreground">
                来源是 models.dev 格式的 JSON（provider → 模型规格）。URL 来源刷新时写入{' '}
                <code className="font-mono text-foreground">sources/&lt;id&gt;.json</code>；本地来源直接读文件。
            </p>
            <Input
                value={id}
                onChange={(event) => setId(event.target.value)}
                placeholder="来源 id（如 my-gateway）"
                className="h-7 text-xs"
            />
            <Input
                value={url}
                onChange={(event) => setUrl(event.target.value)}
                placeholder="URL 地址（如 https://…/models.dev.json）"
                className="h-7 text-xs"
            />
            <Input
                value={file}
                onChange={(event) => setFile(event.target.value)}
                placeholder="或本地文件路径（相对 model/）"
                className="h-7 text-xs"
            />
            {hint === undefined ? null : <p className="text-xs text-destructive">{hint}</p>}
            <div className="flex justify-end gap-2">
                <Button type="button" variant="ghost" size="xs" onClick={onDone}>
                    取消
                </Button>
                <Button type="button" variant="outline" size="xs" disabled={busy} onClick={submit}>
                    添加
                </Button>
            </div>
        </div>
    );
}

