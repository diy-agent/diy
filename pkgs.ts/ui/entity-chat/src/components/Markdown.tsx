// Markdown —— 中性的 markdown 渲染（react-markdown + gfm），不依赖任何 UI 库。
//
// 为什么自己写：Astryx 自带的 Markdown 绑在它的设计系统上，而 shadcn 面是全裸 Tailwind、
// 不该为一个 markdown 去引聊天框架。这里只做"文本 → HTML"这一件事，两面共用。

import * as React from 'react';
import ReactMarkdown, { defaultUrlTransform } from 'react-markdown';
import remarkGfm from 'remark-gfm';

import { normalizeUrls } from '../normalizeUrls';
import { escapeHtml, highlightCode, languageOf } from './highlight';
import { Button } from '@diy-agent/ui-shadcn';
import { UnitRefChip } from './UnitRefChip';

/**
 * 「这段 code 处在 <pre> 里」= 块级代码块。
 *
 * 为什么不能用 className 判：react-markdown 从 v9 起去掉了 `code` 的 `inline` 参数，而 className 只带
 * `language-xxx`、**没写语言的围栏就是空串** —— 于是「行内 code」和「无语言代码块」长得一模一样。
 * 早先按 `language === undefined` 判行内，代价是无语言围栏整块被当行内渲染：换行被 CSS 折叠、
 * 字体不等宽，看起来就是「一段不换行的普通文字」（2026-12-02 用户报的原话）。
 *
 * 所以判据换成结构性的：`<pre>` 在渲染时声明「我在块级」，它包住的 code 读这个 context。
 */
const InBlockCode = React.createContext(false);

export const Markdown = React.memo(function Markdown({
    text,
    onLinkClick,
}: {
    text: string;
    /** 点击链接时额外处理（桌面端开真正的浏览器窗口）；返回 false = 已拦下默认跳转 */
    onLinkClick?: (href: string, event: React.MouseEvent<HTMLAnchorElement>) => false | void;
}) {
    // 渲染前先把「裹起来的地址」规范化：GFM 只认裸 URL，裹了 `**` / 反引号 / 中文括号就点不开
    // （2026-11-30 实测 about:blank#blocked）。提示词那边也在治（`OUTPUT_CONVENTIONS`），
    // 这一层是「就算模型违反也不让用户踩坑」的底线。
    const safe = normalizeUrls(text);
    return (
        <div className="text-sm leading-relaxed break-words">
            <ReactMarkdown
                remarkPlugins={[remarkGfm]}
                // react-markdown 默认会把**不认识的协议**抹成空串（`unit:xxx` → ''），
                // 那样 chip 就永远拿不到 id。只给自定义 scheme 放行，其余照旧走默认变换（防 XSS）。
                urlTransform={(url) => (url.startsWith('unit:') ? url : defaultUrlTransform(url))}
                components={{
                    p: ({ children }) => <p className="my-1.5">{children}</p>,
                    // 字号只用 DESIGN.md §2 的刻度（不写 text-[17px] 这类任意值）：级差靠字重与间距拉。
                    h1: ({ children }) => <h1 className="mt-3 mb-1.5 text-base font-semibold">{children}</h1>,
                    h2: ({ children }) => <h2 className="mt-3 mb-1.5 text-sm font-semibold">{children}</h2>,
                    h3: ({ children }) => <h3 className="mt-2 mb-1 text-sm font-medium">{children}</h3>,
                    ul: ({ children }) => <ul className="my-1.5 list-disc pl-5">{children}</ul>,
                    ol: ({ children }) => <ol className="my-1.5 list-decimal pl-5">{children}</ol>,
                    li: ({ children }) => <li className="my-0.5">{children}</li>,
                    a: ({ children, href }) => {
                        // `[标题](unit:ID)` —— 需求引用：渲染成 chip（悬停看状态/验收，点开跳过去）。
                        // 仍然是**标准链接语法**，只是 scheme 自定义（见 components/UnitRefChip.tsx 头注）。
                        if (href !== undefined && href.startsWith('unit:')) {
                            return <UnitRefChip unitId={href.slice('unit:'.length)} label={children} />;
                        }
                        // 颜色用语义变量（DESIGN.md §1），不写 sky-400 这类固定值。
                        return (
                            <a
                                href={href}
                                target="_blank"
                                rel="noreferrer"
                                className="text-primary underline underline-offset-2"
                                onClick={
                                    onLinkClick === undefined
                                        ? undefined
                                        : (event) => {
                                              onLinkClick(href ?? '', event);
                                          }
                                }
                            >
                                {children}
                            </a>
                        );
                    },
                    code: ({ className, children }) => {
                        const inBlock = React.useContext(InBlockCode);
                        if (!inBlock) {
                            return (
                                <code className="rounded bg-muted/70 px-1 py-0.5 font-mono text-xs">{children}</code>
                            );
                        }
                        // 块级：没写语言也要当代码块画（不写语言 ≠ 行内）
                        const language = languageOf(className);
                        const code = String(children ?? '').replace(/\n$/, '');
                        // 没写语言就不猜：highlightAuto 对中文 / 路径这类内容常把大段文字标成彩色
                        // selector / keyword，比纯灰更难读 —— 原样转义输出。
                        const html = language === undefined ? escapeHtml(code) : highlightCode(code, language);
                        return (
                            // 背景用语义色（不再靠 highlight.js 的黑底）：浅色主题下才不会出现一块黑洞
                            <div className="my-2 overflow-hidden rounded-md border border-border/60 bg-muted/40">
                                <div className="flex items-center justify-between bg-muted/60 px-2.5 py-1 text-xs text-muted-foreground">
                                    <span className="font-mono lowercase">{language ?? 'text'}</span>
                                    <Button
                                        variant="ghost"
                                        size="icon-xs"
                                        onClick={() => void navigator.clipboard?.writeText(code)}
                                        className="h-auto px-1"
                                    >
                                        复制
                                    </Button>
                                </div>
                                <pre tabIndex={0} className="overflow-x-auto p-2.5 text-xs leading-relaxed">
                                    <code
                                        className="hljs bg-transparent p-0"
                                        dangerouslySetInnerHTML={{ __html: html }}
                                    />
                                </pre>
                            </div>
                        );
                    },
                    // 这里刻意**不产生 DOM**：块级代码的容器由 code 自己画（它才是拿得到高亮结果的地方）。
                    // 它的唯一职责是把「我在块级」传下去（见文件头的 InBlockCode）。
                    pre: ({ children }) => <InBlockCode.Provider value>{children}</InBlockCode.Provider>,
                    blockquote: ({ children }) => (
                        <blockquote className="my-1.5 border-l-2 border-border pl-3 text-muted-foreground">
                            {children}
                        </blockquote>
                    ),
                    table: ({ children }) => (
                        <div className="my-2 overflow-x-auto">
                            <table className="w-full border-collapse text-xs">{children}</table>
                        </div>
                    ),
                    th: ({ children }) => (
                        <th className="border border-border bg-muted/50 px-2 py-1 text-left font-semibold">
                            {children}
                        </th>
                    ),
                    td: ({ children }) => <td className="border border-border px-2 py-1">{children}</td>,
                    hr: () => <hr className="my-3 border-border" />,
                    // 宿主刻意不引 Tailwind preflight，img 没有缺省约束 —— 一张大图会直接把气泡撑开
                    img: ({ src, alt, title }) => (
                        <img
                            src={src}
                            alt={alt ?? ''}
                            title={title}
                            className="my-1.5 max-w-full rounded-md border border-border/60"
                        />
                    ),
                }}
            >
                {safe}
            </ReactMarkdown>
        </div>
    );
});
