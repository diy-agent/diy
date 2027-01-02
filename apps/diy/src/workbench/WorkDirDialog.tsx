// WorkDirDialog.tsx —— Work 卡「工作目录」入口：taskDir（白板 / 数据交换）只读浏览。
//
// Work #352 u8：工作目录 = 任务目录（`<数据根>/tasks/<日期>/<Work id>/`），约定 brief.md（工作定义真源）/
// notes/（白板）/ files/（数据交换）/ journal.jsonl / artifacts/。这个弹窗只做三件事：
//   · 显示路径（可复制）；
//   · 列顶层条目（文件大小 / 目录子项数）；
//   · 有 brief.md 就把全文摆出来看。
// 不做编辑、不做权限（先观察）。
import { Copy } from 'lucide-react';
import * as React from 'react';

import { Button } from '@diy-agent/ui-shadcn'; // unit-boundary-ok: apps/diy 是顶层 app（无跨群消费者），与同目录面板同约定
import { Modal, diy } from '@diy-agent/entity-chat'; // unit-boundary-ok: apps/diy 是顶层 app（无跨群消费者），与同目录面板同约定

type WorkDirAnswer = {
    workDir: string;
    exists: boolean;
    brief?: string;
    entries: Array<{ name: string; kind: 'file' | 'dir'; size?: number; count?: number }>;
};

type WorkDirFileAnswer = {
    path: string;
    size: number;
    kind: 'text' | 'binary' | 'too-large';
    content?: string;
};

function formatBytes(size: number): string {
    if (size < 1024) return `${String(size)} B`;
    if (size < 1024 * 1024) return `${String(Math.round(size / 1024))} KB`;
    return `${(size / 1024 / 1024).toFixed(1)} MB`;
}

export function WorkDirDialog({
    workId,
    workTitle,
    onClose,
}: {
    workId: string;
    workTitle: string;
    onClose: () => void;
}): React.JSX.Element {
    const [data, setData] = React.useState<WorkDirAnswer | null>(null);
    const [error, setError] = React.useState<string | null>(null);
    const [copied, setCopied] = React.useState(false);
    // 点文件名展开预览（只读；Work #354 u5）：同一文件再点一次收起
    const [previewPath, setPreviewPath] = React.useState<string | null>(null);
    const [preview, setPreview] = React.useState<WorkDirFileAnswer | null>(null);
    const [previewError, setPreviewError] = React.useState<string | null>(null);
    const [previewLoading, setPreviewLoading] = React.useState(false);
    const previewSeq = React.useRef(0);
    const requestSeq = React.useRef(0);

    React.useEffect(() => {
        const token = ++requestSeq.current;
        setData(null);
        setError(null);
        setCopied(false);
        void diy.works
            .workDir(workId)
            .then((value) => {
                if (token === requestSeq.current) setData(value);
            })
            .catch((err: unknown) => {
                if (token === requestSeq.current) setError(err instanceof Error ? err.message : String(err));
            });
        return () => {
            requestSeq.current += 1;
        };
    }, [workId]);

    const togglePreview = (name: string): void => {
        if (previewPath === name) {
            previewSeq.current += 1;
            setPreviewPath(null);
            setPreview(null);
            setPreviewError(null);
            setPreviewLoading(false);
            return;
        }
        const token = ++previewSeq.current;
        setPreviewPath(name);
        setPreview(null);
        setPreviewError(null);
        setPreviewLoading(true);
        void diy.works
            .workDirFile(workId, name)
            .then((value) => {
                if (token !== previewSeq.current) return;
                setPreviewLoading(false);
                setPreview(value);
            })
            .catch((err: unknown) => {
                if (token !== previewSeq.current) return;
                setPreviewLoading(false);
                setPreviewError(err instanceof Error ? err.message : String(err));
            });
    };

    const copyPath = (): void => {
        if (data === null) return;
        const write = navigator.clipboard?.writeText(data.workDir);
        if (write === undefined) return;
        void write
            .then(() => {
                setCopied(true);
            })
            .catch(() => {
                /* 剪贴板不可用：路径文本本身就摆在那里，可手动选中复制 */
            });
    };

    return (
        <Modal title={`工作目录 · ${workTitle}`} onClose={onClose} size="wide">
            <div className="flex min-w-0 flex-col gap-2 text-xs" data-workdir-dialog={workId}>
                {error !== null ? <div className="text-destructive">读取工作目录失败：{error}</div> : null}
                {data === null && error === null ? <div className="text-muted-foreground">读取中…</div> : null}
                {data !== null ? (
                    <>
                        <div className="flex min-w-0 flex-wrap items-center gap-2">
                            <code
                                className="min-w-0 flex-1 break-all rounded-md border border-border bg-background/60 px-2 py-1"
                                data-workdir-path={workId}
                            >
                                {data.workDir}
                            </code>
                            <Button
                                size="xs"
                                variant="outline"
                                data-workdir-copy={workId}
                                title="复制路径"
                                onClick={copyPath}
                            >
                                <Copy className="size-3.5" />
                                {copied ? '已复制' : '复制路径'}
                            </Button>
                        </div>
                        {!data.exists ? (
                            <div className="text-muted-foreground" data-workdir-missing={workId}>
                                目录还没建（写 brief.md / notes/ / files/ 时才按需创建）。
                            </div>
                        ) : null}
                        {data.entries.length > 0 ? (
                            <section className="flex min-w-0 flex-col gap-1" data-workdir-entries={workId}>
                                <div className="font-medium">目录清单</div>
                                <ul className="flex max-h-40 min-w-0 flex-col gap-0.5 overflow-y-auto rounded-md border border-border bg-background/60 px-2 py-1.5">
                                    {data.entries.map((entry) => (
                                        <li key={entry.name} className="flex min-w-0 items-center gap-2">
                                            {entry.kind === 'file' ? (
                                                <button
                                                    type="button"
                                                    data-workdir-file={entry.name}
                                                    title="点一下看内容（只读预览）"
                                                    onClick={() => togglePreview(entry.name)}
                                                    className={`min-w-0 flex-1 break-all text-left hover:underline ${
                                                        previewPath === entry.name ? 'font-medium underline' : ''
                                                    }`}
                                                >
                                                    {entry.name}
                                                </button>
                                            ) : (
                                                <span className="min-w-0 flex-1 break-all">{entry.name}/</span>
                                            )}
                                            <span className="shrink-0 text-muted-foreground">
                                                {entry.kind === 'dir'
                                                    ? `${String(entry.count ?? 0)} 项`
                                                    : entry.size === undefined
                                                      ? ''
                                                      : formatBytes(entry.size)}
                                            </span>
                                        </li>
                                    ))}
                                </ul>
                            </section>
                        ) : null}
                        {previewPath === null ? null : (
                            <section className="flex min-w-0 flex-col gap-1" data-workdir-preview={previewPath}>
                                <div className="flex min-w-0 items-center gap-2 font-medium">
                                    <span className="min-w-0 flex-1 break-all">预览：{previewPath}</span>
                                    {preview === null ? null : (
                                        <span className="shrink-0 text-muted-foreground">{formatBytes(preview.size)}</span>
                                    )}
                                </div>
                                {previewLoading ? <div className="text-muted-foreground">读取中…</div> : null}
                                {previewError !== null ? (
                                    <div className="text-destructive">读不了这个文件：{previewError}</div>
                                ) : null}
                                {preview !== null && preview.kind === 'text' ? (
                                    <pre className="max-h-72 min-w-0 overflow-auto whitespace-pre-wrap break-words rounded-md border border-border bg-background/60 px-2 py-1.5 font-mono leading-4">
                                        {preview.content ?? ''}
                                    </pre>
                                ) : null}
                                {preview !== null && preview.kind === 'binary' ? (
                                    <div className="text-muted-foreground">二进制 / 非文本文件，不预览。</div>
                                ) : null}
                                {preview !== null && preview.kind === 'too-large' ? (
                                    <div className="text-muted-foreground">
                                        文件过大（{formatBytes(preview.size)}），不预览（上限 256 KB）。
                                    </div>
                                ) : null}
                            </section>
                        )}
                        {data.brief === undefined ? null : (
                            <section className="flex min-w-0 flex-col gap-1" data-workdir-brief={workId}>
                                <div className="font-medium">brief.md（工作定义 / 设计，真源）</div>
                                <pre className="max-h-60 min-w-0 overflow-auto whitespace-pre-wrap break-words rounded-md border border-border bg-background/60 px-2 py-1.5 font-sans">
                                    {data.brief}
                                </pre>
                            </section>
                        )}
                    </>
                ) : null}
            </div>
        </Modal>
    );
}
