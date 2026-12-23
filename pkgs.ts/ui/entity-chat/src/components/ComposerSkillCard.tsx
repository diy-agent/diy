// ComposerSkillCard —— 输入框里 `/skill:<名>` chip 的悬停卡片（u100）。
//
// 与消息历史里的 `SkillInlineCitation` 用**同一个 `SkillCard`**（打开目录 / 看源码 /
// 最大化 / 拖高完全一致）；区别只是数据来路：消息带快照，输入框按需走
// `skills.read` 读 SKILL.md（hover 才拉，读完按 chatId+name 缓存）。
import * as React from 'react';

import type { ChatSkillRef } from '@diy-agent/protocol';

import { diy2, useSelectedChat } from '../store';
import { SkillCard } from './SkillCitation';

const cache = new Map<string, Promise<ChatSkillRef | undefined>>();

/** 测试 / 运维：清掉按需读取缓存 */
export function clearComposerSkillCardCache(): void {
    cache.clear();
}

function loadSkill(chatId: string, name: string): Promise<ChatSkillRef | undefined> {
    const key = `${chatId}\u0000${name}`;
    const existing = cache.get(key);
    if (existing !== undefined) return existing;
    const request = (async (): Promise<ChatSkillRef | undefined> => {
        try {
            const read = (diy2 as { skills?: { read?: (input: { chatId?: string; name: string }) => Promise<{
                name: string;
                desc: string;
                path: string;
                content?: string;
                raw?: string;
            }> } }).skills?.read;
            if (read === undefined) return undefined;
            const row = await read({ chatId, name });
            return {
                name: row.name,
                desc: row.desc,
                ...(row.path === '' ? {} : { path: row.path }),
                ...(row.content === undefined ? {} : { content: row.content }),
                ...(row.raw === undefined ? {} : { source: row.raw }),
            };
        } catch {
            return undefined;
        }
    })();
    cache.set(key, request);
    return request;
}

/** 输入框 skill chip 的悬停卡片（数据按需读；渲染复用消息历史的 SkillCard） */
export function ComposerSkillCard({ name }: { name: string }): React.JSX.Element {
    const chat = useSelectedChat();
    const [skill, setSkill] = React.useState<ChatSkillRef | undefined>(undefined);
    const [failed, setFailed] = React.useState(false);

    React.useEffect(() => {
        let alive = true;
        setSkill(undefined);
        setFailed(false);
        if (chat === undefined) return;
        void loadSkill(chat.id, name).then((row) => {
            if (!alive) return;
            if (row === undefined) setFailed(true);
            else setSkill(row);
        });
        return () => {
            alive = false;
        };
    }, [chat?.id, name]);

    if (skill === undefined) {
        return (
            <div
                data-slot="skill-card"
                className="w-80 max-w-full rounded-lg bg-popover p-3 text-xs text-muted-foreground shadow-md ring-1 ring-foreground/10"
            >
                {failed ? `读不到技能 ${name}（可能已删除或改名）` : '读取技能…'}
            </div>
        );
    }
    return <SkillCard skill={skill} />;
}
