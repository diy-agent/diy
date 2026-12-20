// inline-citation.tsx —— shadcn AI Elements 的 Inline Citation（base 风格，2026-12-10）
//
// 官方形态（https://ui.shadcn.com/docs/ai-elements/base/inline-citation）：
//   「一句话里的一条来源，悬停打开」—— 本体是 Hover Card 挂在 Button（xs）上，
//   不是 Badge：Trigger 要能拿键盘焦点。
//
// 与官方的差异只有两处，都是我们的约束：
//   · 文案中文（sr-only 的「新窗口打开」）
//   · 圆角 / 边框走语义变量与 Tailwind 刻度（docs/standards/design.md §2 / §3，禁任意值）
//
// 纯展示：不知道「引用」从哪来（remark 插件 / 手写都行），props 进 DOM 出。

import * as React from 'react';

import { cn } from '../../lib/cn';
import { Button } from './button';
import { HoverCard, HoverCardContent, HoverCardTrigger } from './hover-card';

/** 外层包一下：整句里的一组引用（官方也这么包，`group` 让 Text 能在悬停时高亮）。 */
function InlineCitation({ className, ...props }: React.ComponentProps<'span'>) {
    return <span data-slot="inline-citation" className={cn('group inline', className)} {...props} />;
}

/** 句子本身：悬停整组引用时给一点底色，让人看出「这句话有出处」。 */
function InlineCitationText({ className, ...props }: React.ComponentProps<'span'>) {
    return (
        <span
            data-slot="inline-citation-text"
            className={cn('transition-colors group-hover:bg-muted/60', className)}
            {...props}
        />
    );
}

function InlineCitationCard(props: React.ComponentProps<typeof HoverCard>) {
    return <HoverCard data-slot="inline-citation-card" {...props} />;
}

function InlineCitationCardTrigger({
    className,
    ...props
}: React.ComponentProps<typeof HoverCardTrigger> & { className?: string }) {
    // 官方用 `render` 把 Trigger 换成 Button（Base UI 的写法，不是 asChild）：
    // 这样能拿键盘焦点，也能吃到 Button 的 xs 高度 / 圆角。
    return (
        <HoverCardTrigger
            data-slot="inline-citation-card-trigger"
            delay={10}
            closeDelay={100}
            render={<Button variant="secondary" size="xs" className={className} />}
            {...props}
        />
    );
}

function InlineCitationCardBody({ className, ...props }: React.ComponentProps<typeof HoverCardContent>) {
    return (
        <HoverCardContent
            data-slot="inline-citation-card-body"
            /*
             * 位置（2026-12-12 用户：卡片不要「悬浮在鼠标上方」挡视线）：
             *   · `align="start"` —— 卡片左缘对齐触发词，而不是居中盖住两侧文字；
             *   · `sideOffset=8` —— 离触发词远一点，鼠标停在词上时不会被卡片压住。
             * 方向本身交给 `collisionAvoidance`（空间不足自动翻）。
             */
            align="start"
            sideOffset={8}
            className={cn('relative w-80 max-w-[calc(100vw-2rem)] p-0', className)}
            {...props}
        />
    );
}

/** 一条来源：标题 + 说明 + 可点的 URL（新窗口）。 */
function InlineCitationSource({
    title,
    url,
    description,
    className,
    ...props
}: React.ComponentProps<'div'> & { title?: React.ReactNode; url?: string; description?: React.ReactNode }) {
    return (
        <div data-slot="inline-citation-source" className={cn('flex flex-col gap-1 p-3', className)} {...props}>
            {title !== undefined && <div className="text-sm font-medium">{title}</div>}
            {description !== undefined && <p className="text-xs text-muted-foreground">{description}</p>}
            {url !== undefined && (
                <a
                    href={url}
                    target="_blank"
                    rel="noreferrer"
                    className="text-xs break-all text-muted-foreground underline-offset-4 hover:underline"
                >
                    {url}
                    <span className="sr-only">（新窗口打开）</span>
                </a>
            )}
        </div>
    );
}

/** 出处正文（引用的原话 / 摘要）。 */
function InlineCitationQuote({ className, ...props }: React.ComponentProps<'blockquote'>) {
    return (
        <blockquote
            data-slot="inline-citation-quote"
            className={cn('border-t px-3 py-2 text-xs text-muted-foreground', className)}
            {...props}
        />
    );
}

export {
    InlineCitation,
    InlineCitationText,
    InlineCitationCard,
    InlineCitationCardTrigger,
    InlineCitationCardBody,
    InlineCitationSource,
    InlineCitationQuote,
};
