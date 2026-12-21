// shadcn-markdown.tsx —— chat-view 的通用 Markdown 渲染（react-markdown + gfm）。
//
// 原住在已删除的 agent-chat.tsx（AgentChatShadcn 简化聊天件）；聊天渲染统一到
// ChatViewSurface 后，只保留这一份 Markdown 渲染给 chat-view/markdown.tsx 用。

import type { ReactNode } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

import { normalizeFences } from '@diy-agent/agent-ui';
import { MediaZoom, cn } from '@diy-agent/ui-shadcn';

/** markdown 渲染（react-markdown + gfm）：标题/列表/表格/链接/行内代码；``` 围栏已由上层拆走 */
export function ShadcnMarkdown({ text }: { text: string }): ReactNode {
    return (
        <div className="text-sm leading-relaxed break-words">
            <ReactMarkdown
                remarkPlugins={[remarkGfm]}
                components={{
                    p: ({ children }) => <p className="my-1">{children}</p>,
                    h1: ({ children }) => <h1 className="mt-2 mb-1 text-base font-semibold">{children}</h1>,
                    h2: ({ children }) => <h2 className="mt-2 mb-1 text-sm font-semibold">{children}</h2>,
                    h3: ({ children }) => <h3 className="mt-1.5 mb-0.5 text-sm font-medium">{children}</h3>,
                    ul: ({ children }) => <ul className="my-1 list-disc pl-5">{children}</ul>,
                    ol: ({ children }) => <ol className="my-1 list-decimal pl-5">{children}</ol>,
                    li: ({ children }) => <li className="my-0.5">{children}</li>,
                    a: ({ children, href }) => (
                        <a href={href} target="_blank" rel="noreferrer" className="text-primary underline underline-offset-2">
                            {children}
                        </a>
                    ),
                    code: ({ className, children }) => (
                        <code className={cn('rounded bg-muted px-1 py-0.5 font-mono text-xs', className)}>{children}</code>
                    ),
                    pre: ({ children }) => (
                        <pre className="my-1 overflow-auto rounded-lg bg-muted p-2 font-mono text-xs">{children}</pre>
                    ),
                    blockquote: ({ children }) => (
                        <blockquote className="my-1 border-l-2 border-border pl-2 text-muted-foreground">{children}</blockquote>
                    ),
                    table: ({ children }) => <table className="my-1 w-full border-collapse text-xs">{children}</table>,
                    th: ({ children }) => (
                        <th className="border border-border px-1.5 py-1 text-left font-medium">{children}</th>
                    ),
                    td: ({ children }) => <td className="border border-border px-1.5 py-1">{children}</td>,
                    // 嵌入图片：双击打开放大浮层（与 diy2 的 Markdown img 同一套）
                    img: ({ src, alt, title }) => {
                        if (src === undefined) return null;
                        return (
                            <MediaZoom
                                title={title ?? alt ?? '图片'}
                                content={
                                    <img
                                        src={src}
                                        alt={alt ?? ''}
                                        className="rounded-md object-contain"
                                        draggable={false}
                                    />
                                }
                            >
                                <img
                                    src={src}
                                    alt={alt ?? ''}
                                    title={title}
                                    className="my-1 max-w-full rounded-md border border-border"
                                />
                            </MediaZoom>
                        );
                    },
                }}
            >
                {normalizeFences(text)}
            </ReactMarkdown>
        </div>
    );
}
