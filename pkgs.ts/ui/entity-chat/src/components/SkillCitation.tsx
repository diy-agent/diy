// SkillCitation —— 用户消息里的 `/skill:<名>` 内联技能块（u65）：shadcn InlineCitation。
//
// 样式对齐输入框里的 skill 富文本块（`.cn-skill-chip`，mono 小圆角）：消息正文里的
// `/skill:<名>` 不再挂到气泡上方的卡片，而是就地渲染成 inline 块；hover（/键盘聚焦）
// 弹出信息卡：技能名 + 说明 + SKILL.md path + 正文。
//
// 数据来自服务端结构化字段 `item.data.skills`（name/desc/path/content）；老消息没有
// path/content 时卡片如实兜底，不假装有。

import * as React from 'react';

import type { ChatSkillRef } from '@diy-agent/protocol';
import {
    InlineCitation,
    InlineCitationCard,
    InlineCitationCardBody,
    InlineCitationCardTrigger,
    InlineCitationQuote,
    InlineCitationSource,
} from '@diy-agent/ui-shadcn';

/** 一条内联技能块：hover 弹出的信息卡给技能名 / 说明 / path / 正文 */
export function SkillInlineCitation({
    skill,
    label,
}: {
    skill: ChatSkillRef;
    label: string;
}): React.JSX.Element {
    return (
        <InlineCitation>
            <InlineCitationCard>
                <InlineCitationCardTrigger
                    className="mx-0.5 font-mono text-xs font-normal"
                    title={`技能 ${skill.name}`}
                >
                    {label}
                </InlineCitationCardTrigger>
                <InlineCitationCardBody>
                    <InlineCitationSource
                        title={`技能 ${skill.name}`}
                        description={skill.desc ?? '技能引用（悬停查看 SKILL.md 与正文）'}
                    />
                    {skill.path === undefined ? null : (
                        <div className="border-t px-3 py-2 font-mono text-xs break-all text-muted-foreground">
                            {skill.path}
                        </div>
                    )}
                    <InlineCitationQuote className="max-h-64 overflow-auto whitespace-pre-wrap break-words font-mono text-foreground">
                        {skill.content ?? '（这条消息没有存正文：旧消息或技能文件当时读不了）'}
                    </InlineCitationQuote>
                </InlineCitationCardBody>
            </InlineCitationCard>
        </InlineCitation>
    );
}

const SKILL_TOKEN_SOURCE = '\\/skills?:([A-Za-z0-9_.-]+)';

/** 正文里的 `/skill:<名>` → inline 技能块（匹配到的技能才换；没匹配的保持原文） */
export function UserMessageText({
    text,
    skills,
}: {
    text: string;
    skills?: readonly ChatSkillRef[];
}): React.JSX.Element {
    if (skills === undefined || skills.length === 0) return <>{text}</>;
    const byName = new Map(skills.map((skill) => [skill.name, skill]));
    const nodes: React.ReactNode[] = [];
    let last = 0;
    let key = 0;
    for (const match of text.matchAll(new RegExp(SKILL_TOKEN_SOURCE, 'g'))) {
        const index = match.index ?? 0;
        const name = match[1] ?? '';
        const skill = byName.get(name);
        if (skill === undefined) continue;
        if (index > last) nodes.push(text.slice(last, index));
        nodes.push(<SkillInlineCitation key={`${name}-${String(key)}`} skill={skill} label={match[0]} />);
        key += 1;
        last = index + match[0].length;
    }
    if (nodes.length === 0) return <>{text}</>;
    if (last < text.length) nodes.push(text.slice(last));
    return <>{nodes}</>;
}
