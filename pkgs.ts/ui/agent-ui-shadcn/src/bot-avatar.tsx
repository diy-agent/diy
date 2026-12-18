// bot-avatar.tsx —— 发言人头像 + 时间（与 entity-chat 聊天页同一套视觉）。
//
// 头像：人 = User 图标，bot = Bot 图标；颜色用 author.color（同一个人跨消息可辨认）。
// 时间：今天 HH:mm / 跨天 M/D HH:mm，悬停给完整本地时间。

import { Bot, User } from 'lucide-react';
import type { CSSProperties, ReactNode } from 'react';

export interface AvatarAuthor {
    id?: string;
    name?: string;
    color?: string;
    role?: string;
}

export function BotAvatar({
    author,
    size = 20,
    style,
}: {
    author?: AvatarAuthor;
    size?: number;
    style?: CSSProperties;
}): ReactNode {
    const color = author?.color ?? '#9ca3af';
    const Icon = author?.role === 'human' ? User : Bot;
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

/** 时间：今天 HH:mm / 跨天 M/D HH:mm；title 给完整本地时间 */
export function ChatTime({ at }: { at: number | undefined }): ReactNode {
    if (at === undefined) return null;
    const date = new Date(at);
    const now = new Date();
    const sameDay =
        date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth() && date.getDate() === now.getDate();
    const hh = String(date.getHours()).padStart(2, '0');
    const mm = String(date.getMinutes()).padStart(2, '0');
    const text = sameDay ? `${hh}:${mm}` : `${String(date.getMonth() + 1)}/${String(date.getDate())} ${hh}:${mm}`;
    return (
        <span title={date.toLocaleString()} className="tabular-nums">
            {text}
        </span>
    );
}
