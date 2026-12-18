// bot-avatar.tsx —— 发言人头像 + 时间（搬自 entity-chat BotAvatar / Surface Time，原样式）。
//
// 头像：人 = User，project = Folder，task = ListTodo，其他 = Bot；颜色用 author.color。
// 时间：今天 HH:mm / 同年 MM-DD HH:mm / 跨年 YYYY-MM-DD HH:mm，悬停给完整本地时间。

import { Bot, Folder, ListTodo, User } from 'lucide-react';
import type { CSSProperties, ReactNode } from 'react';

export interface AvatarAuthor {
    id?: string;
    name?: string;
    color?: string;
    role?: string;
}

export type AvatarKind = 'human' | 'project' | 'task' | 'bot';

export function BotAvatar({
    author,
    kind,
    size = 22,
    style,
}: {
    author?: AvatarAuthor;
    /** 容器类型（entity-chat 从房间取；缺省按 author.role 判断） */
    kind?: AvatarKind;
    size?: number;
    style?: CSSProperties;
}): ReactNode {
    const color = author?.color ?? '#9ca3af';
    const resolved: AvatarKind = kind ?? (author?.role === 'human' ? 'human' : 'bot');
    const Icon = resolved === 'human' ? User : resolved === 'project' ? Folder : resolved === 'task' ? ListTodo : Bot;
    return (
        <span
            aria-hidden
            className="inline-flex shrink-0 items-center justify-center rounded-full"
            style={{
                width: size,
                height: size,
                color,
                background: `color-mix(in oklab, ${color} 22%, transparent)`,
                ...style,
            }}
        >
            <Icon style={{ width: size * 0.58, height: size * 0.58 }} strokeWidth={2.2} />
        </span>
    );
}

/** 绝对时间（悬停 title）：YYYY-MM-DD HH:mm */
export function formatAtAbsolute(at: number | undefined): string | undefined {
    if (at === undefined) return undefined;
    const date = new Date(at);
    const pad = (n: number): string => String(n).padStart(2, '0');
    return `${String(date.getFullYear())}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** 列表 / 消息头上的时刻：今天 HH:mm / 同年 MM-DD HH:mm / 跨年 YYYY-MM-DD HH:mm */
export function formatClock(at: number | undefined, now: number = Date.now()): string | undefined {
    if (at === undefined) return undefined;
    const date = new Date(at);
    const pad = (n: number): string => String(n).padStart(2, '0');
    const clock = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
    const today = new Date(now);
    if (date.toDateString() === today.toDateString()) return clock;
    const monthDay = `${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
    return date.getFullYear() === today.getFullYear()
        ? `${monthDay} ${clock}`
        : `${String(date.getFullYear())}-${monthDay} ${clock}`;
}

/** 消息时间（原 Surface Time 的口径） */
export function ChatTime({ at }: { at: number | undefined }): ReactNode {
    if (at === undefined) return null;
    return (
        <span title={formatAtAbsolute(at)} className="tabular-nums">
            {formatClock(at)}
        </span>
    );
}
