// attachments.tsx —— 公共附件能力（批 18 / u58 第二刀）。
//
// 从 entity-chat 的 useComposerAttachments / AttachmentsRow / MessageAttachments 抽出来：
// 规则与框架无关（先上传再发送、上限 8、预览 URL 回收、后端不给上传口就禁用入口），
// 差别只在上传 / 读取这两个 IO 从哪里来（props 注入，缺省没有 = 不支持）。
// 主 app（diy2）与 demo 共用这一份；域字段多的 ref（displayName / bytes / kind）在这里做归一。

import * as React from 'react';
import type { ReactNode } from 'react';

import type { AgentAttachmentRef } from '@diy-agent/agent-protocol';
import { MediaZoom } from '@diy-agent/ui-shadcn';

/** 一条待发附件 */
export interface PendingAttachment {
    readonly ref: AgentAttachmentRef;
    /** 本地预览 URL（`blob:`）；非图片为 undefined */
    readonly preview?: string;
    /** 显示名（服务端嗅探后的真名） */
    readonly name: string;
}

/** 一次发送最多带几个 */
export const MAX_PENDING_ATTACHMENTS = 8;

/** 上传入口（与 `AgentClient.putAttachment` 同形；demo/宿主自己给） */
export type AttachmentUploader = (input: {
    bytes: Uint8Array;
    name?: string;
    mime?: string;
    source?: 'paste' | 'drop' | 'pick' | 'tool';
}) => Promise<AgentAttachmentRef>;

export interface ComposerAttachmentsOptions {
    /** 上传口；不传 = 后端不支持附件（supported=false，界面据此禁用入口） */
    putAttachment?: AttachmentUploader;
    /** 换房间 / 换线程时清空（草稿按房间分开，附件同理） */
    resetKey?: string;
}

export interface ComposerAttachments {
    readonly items: readonly PendingAttachment[];
    readonly supported: boolean;
    readonly busy: boolean;
    readonly error: string | undefined;
    addFiles: (files: readonly File[]) => void;
    remove: (ref: AgentAttachmentRef) => void;
    clear: () => void;
    refs: readonly AgentAttachmentRef[] | undefined;
    warn: (message: string) => void;
}

/** 附件显示名（宿主 ref 叫 displayName；通用协议叫 name；都没有就退回 id） */
export function attachmentLabelOf(ref: AgentAttachmentRef): string {
    return ref.displayName ?? ref.name ?? ref.id;
}

/** 附件字节数（宿主 ref 叫 bytes；通用协议叫 size） */
export function attachmentSizeOf(ref: AgentAttachmentRef): number | undefined {
    return ref.bytes ?? ref.size;
}

/** 语义类别：显式 kind 优先，其次按 mime 判 image / file */
export function attachmentKindOf(ref: AgentAttachmentRef): string {
    if (ref.kind !== undefined && ref.kind !== '') return ref.kind;
    if (ref.mime !== undefined && ref.mime.startsWith('image/')) return 'image';
    return 'file';
}

function previewOf(file: File): string | undefined {
    if (!file.type.startsWith('image/')) return undefined;
    if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return undefined;
    try {
        return URL.createObjectURL(file);
    } catch {
        return undefined;
    }
}

function messageOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/** 拖目录时浏览器带 webkitRelativePath：用它当显示名，气泡里才分得清不同目录下的同名文件 */
export function displayNameOf(file: { name: string; webkitRelativePath?: string }): string {
    const relative = file.webkitRelativePath;
    return relative !== undefined && relative !== '' ? relative : file.name;
}

export function limitMessage(total: number, limit: number = MAX_PENDING_ATTACHMENTS): string {
    return total > limit
        ? `这次有 ${total} 个文件，一次最多发 ${limit} 个（先发这些，剩下的再拖一次）`
        : `一次最多 ${limit} 个附件`;
}

/** 待发附件状态：粘贴 / 拖拽 / 选文件 → 先上传拿 ref → 预览行 → 发送带 refs */
export function useComposerAttachments(options: ComposerAttachmentsOptions): ComposerAttachments {
    const { putAttachment, resetKey } = options;
    const [items, setItems] = React.useState<PendingAttachment[]>([]);
    const [busy, setBusy] = React.useState(false);
    const [error, setError] = React.useState<string | undefined>(undefined);
    const supported = putAttachment !== undefined;
    const previews = React.useRef<string[]>([]);

    const dropAll = React.useCallback(() => {
        for (const url of previews.current) URL.revokeObjectURL?.(url);
        previews.current = [];
        setItems([]);
    }, []);

    React.useEffect(() => {
        dropAll();
        setError(undefined);
    }, [resetKey, dropAll]);

    React.useEffect(() => () => dropAll(), [dropAll]);

    const addFiles = React.useCallback(
        (files: readonly File[]) => {
            if (files.length === 0) return;
            if (putAttachment === undefined) {
                setError('当前后端不支持附件');
                return;
            }
            setBusy(true);
            setError(undefined);
            void (async () => {
                const added: PendingAttachment[] = [];
                const upload = async (): Promise<void> => {
                    for (const file of files) {
                        if (items.length + added.length >= MAX_PENDING_ATTACHMENTS) {
                            setError(limitMessage(files.length));
                            break;
                        }
                        const bytes = new Uint8Array(await file.arrayBuffer());
                        if (bytes.byteLength === 0) continue;
                        const name = displayNameOf(file);
                        const ref = await putAttachment({
                            bytes,
                            ...(name === '' ? {} : { name }),
                            ...(file.type === '' ? {} : { mime: file.type }),
                            source: file.name === '' ? 'paste' : 'drop',
                        });
                        const preview = previewOf(file);
                        if (preview !== undefined) previews.current.push(preview);
                        added.push({
                            ref,
                            name: attachmentLabelOf(ref) || name,
                            ...(preview === undefined ? {} : { preview }),
                        });
                    }
                    if (added.length > 0) setItems((current) => [...current, ...added]);
                };
                await upload().then(
                    () => undefined,
                    (failure: unknown) => {
                        setError(`附件上传失败：${messageOf(failure)}`);
                        if (added.length > 0) setItems((current) => [...current, ...added]);
                    },
                );
                setBusy(false);
            })();
        },
        [putAttachment, items.length],
    );

    const remove = React.useCallback((ref: AgentAttachmentRef) => {
        setItems((current) => {
            const target = current.find((item) => item.ref.id === ref.id);
            if (target?.preview !== undefined) {
                URL.revokeObjectURL?.(target.preview);
                previews.current = previews.current.filter((url) => url !== target.preview);
            }
            return current.filter((item) => item.ref.id !== ref.id);
        });
    }, []);

    const warn = React.useCallback((message: string) => setError(message), []);

    return {
        items,
        supported,
        busy,
        error,
        addFiles,
        remove,
        clear: dropAll,
        refs: items.length === 0 ? undefined : items.map((item) => item.ref),
        warn,
    };
}

/** 非图片附件显示「扩展名 + 大小」——没有缩略图也要能看出这是什么 */
function fallbackLabel(ref: AgentAttachmentRef): string {
    const label = attachmentLabelOf(ref);
    const ext = label.includes('.') ? (label.split('.').at(-1) ?? '') : attachmentKindOf(ref);
    const bytes = attachmentSizeOf(ref);
    if (bytes === undefined) return ext.toUpperCase();
    const kb = bytes / 1024;
    const size = kb < 1024 ? `${Math.max(1, Math.round(kb))}K` : `${(kb / 1024).toFixed(1)}M`;
    return `${ext.toUpperCase()}\n${size}`;
}

/** 待发附件的缩略图行（输入框上方那一排） */
export function AttachmentsRow({
    items,
    onRemove,
    busy,
}: {
    items: readonly PendingAttachment[];
    onRemove: (ref: AgentAttachmentRef) => void;
    busy?: boolean;
}): ReactNode {
    if (items.length === 0 && busy !== true) return null;
    return (
        <div className="flex flex-wrap gap-2 py-1" aria-label="待发送的附件">
            {items.map((item) => {
                const label = attachmentLabelOf(item.ref);
                return (
                    <div
                        key={item.ref.id}
                        className="relative flex size-14 items-center justify-center overflow-hidden rounded-lg border bg-muted p-0.5 text-center text-xs leading-tight"
                        title={`${item.name}（${item.ref.mime ?? ''}）`}
                    >
                        {item.preview === undefined ? (
                            <span className="whitespace-pre-line">{fallbackLabel(item.ref)}</span>
                        ) : (
                            <img src={item.preview} alt={label} className="size-full object-cover" />
                        )}
                        <button
                            type="button"
                            className="absolute right-0.5 top-0.5 size-4 cursor-pointer rounded-full bg-foreground/70 text-xs leading-4 text-background"
                            title="移除"
                            onClick={() => onRemove(item.ref)}
                        >
                            ×
                        </button>
                    </div>
                );
            })}
            {busy === true && (
                <div className="flex size-14 items-center justify-center rounded-lg border bg-muted text-xs">
                    上传中…
                </div>
            )}
        </div>
    );
}

// ── 气泡里的附件区（图按需拉 / 非图片给文件条）────────────────────────

const urlCache = new Map<string, string>();
const inflight = new Map<string, Promise<string>>();

async function loadUrl(
    ref: AgentAttachmentRef,
    read: (ref: AgentAttachmentRef) => Promise<{ base64: string; mime: string }>,
): Promise<string> {
    const cached = urlCache.get(ref.id);
    if (cached !== undefined) return cached;
    const running = inflight.get(ref.id);
    if (running !== undefined) return running;
    const task = read(ref).then(({ base64, mime }) => {
        const url = `data:${mime};base64,${base64}`;
        urlCache.set(ref.id, url);
        inflight.delete(ref.id);
        return url;
    });
    inflight.set(ref.id, task);
    return task;
}

function useAttachmentUrl(
    ref: AgentAttachmentRef,
    read: ((ref: AgentAttachmentRef) => Promise<{ base64: string; mime: string }>) | undefined,
): { url?: string; failed: boolean } {
    const direct = ref.url;
    const [state, setState] = React.useState<{ url?: string; failed: boolean }>(() => {
        if (direct !== undefined) return { url: direct, failed: false };
        const cached = urlCache.get(ref.id);
        return cached === undefined ? { failed: false } : { url: cached, failed: false };
    });
    React.useEffect(() => {
        if (direct !== undefined) {
            setState({ url: direct, failed: false });
            return;
        }
        if (read === undefined) return;
        if (urlCache.has(ref.id)) {
            setState({ url: urlCache.get(ref.id), failed: false });
            return;
        }
        let live = true;
        void loadUrl(ref, read).then(
            (url) => {
                if (live) setState({ url, failed: false });
            },
            () => {
                if (live) setState({ failed: true });
            },
        );
        return () => {
            live = false;
        };
    }, [ref, read, direct]);
    return state;
}

function AttachmentBox({ children, title }: { children: ReactNode; title: string }): ReactNode {
    return (
        <div title={title} className="rounded-lg border px-2.5 py-1.5 text-xs text-muted-foreground">
            {children}
        </div>
    );
}

function ImageAttachment({
    attachment,
    read,
    onOpen,
}: {
    attachment: AgentAttachmentRef;
    read?: (ref: AgentAttachmentRef) => Promise<{ base64: string; mime: string }>;
    onOpen?: (url: string) => void;
}): ReactNode {
    const label = attachmentLabelOf(attachment);
    const { url, failed } = useAttachmentUrl(attachment, read);
    if (failed) return <AttachmentBox title={label}>图裂了（文件已不在）</AttachmentBox>;
    if (url === undefined) {
        return <AttachmentBox title={label}>{read === undefined ? `图片：${label}` : '加载中…'}</AttachmentBox>;
    }
    // 单击走原有的 onOpen；双击打开统一的放大浮层（半屏 + 缩放 + 拖高度）
    return (
        <MediaZoom
            title={label}
            content={<img src={url} alt={label} className="rounded-md object-contain" draggable={false} />}
        >
            <img
                src={url}
                alt={label}
                title={label}
                onClick={() => onOpen?.(url)}
                className={`max-h-56 max-w-72 rounded-lg object-contain ${onOpen === undefined ? '' : 'cursor-zoom-in'}`}
            />
        </MediaZoom>
    );
}

function FileChip({ attachment }: { attachment: AgentAttachmentRef }): ReactNode {
    const label = attachmentLabelOf(attachment);
    const bytes = attachmentSizeOf(attachment);
    const size =
        bytes === undefined
            ? ''
            : bytes / 1024 < 1024
              ? `（${Math.max(1, Math.round(bytes / 1024))} KB）`
              : `（${(bytes / 1024 / 1024).toFixed(1)} MB）`;
    const kind = attachmentKindOf(attachment);
    const icon = kind === 'dir' ? '📁' : kind === 'archive' ? '🗜' : '📄';
    return (
        <AttachmentBox title={label}>
            {icon} {label}
            {size}
        </AttachmentBox>
    );
}

export interface MessageAttachmentsProps {
    refs?: readonly AgentAttachmentRef[];
    /** 拉取内容（缺省 = 只显示占位；有 url 的直接用） */
    read?: (ref: AgentAttachmentRef) => Promise<{ base64: string; mime: string }>;
    onOpenImage?: (url: string) => void;
}

/** 一条消息的附件区；没有附件时返回 null（不占任何空间） */
export function MessageAttachments({ refs, read, onOpenImage }: MessageAttachmentsProps): ReactNode {
    if (refs === undefined || refs.length === 0) return null;
    return (
        <div className="mb-1 flex flex-wrap gap-1.5" data-message-attachments>
            {refs.map((attachment) =>
                attachmentKindOf(attachment) === 'image' ? (
                    <ImageAttachment
                        key={attachment.id}
                        attachment={attachment}
                        {...(read === undefined ? {} : { read })}
                        {...(onOpenImage === undefined ? {} : { onOpen: onOpenImage })}
                    />
                ) : (
                    <FileChip key={attachment.id} attachment={attachment} />
                ),
            )}
        </div>
    );
}
