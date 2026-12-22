// RefChip —— 统一引用 chip（u94，2026-12-22 用户裁：只有一种形式 `[显示快照](ref:<type>:<id>)`）。
//
// 正文里所有引用记号（新 `ref:` 链接、旧 md 链接、旧裸文本）都经 `refTokensOf` 识别成
// `RefToken`，再交给这个组件按 `type` 分派到对应的卡片（复用现有组件，不重复写样式）：
//   · task / project / global → MentionChip（按实体 id 现查 chats + 快照回退）
//   · requirement            → RequirementRefChip（有实体 id）或 CiteChip goal（只有号）
//   · batch                  → CiteChip batch
//   · skill                  → SkillInlineCitation（技能卡：正文/源码/打开目录/拖高）
//   · gh                     → CiteChip gh
//   · path                   → CiteChip path
//
// 数据：`ref` 是消息上的统一快照（`item.data.refs` / 时间线 entry.refs）；没有（老消息）时
// 各组件自己按 id / 号现查——查不到就退化成纯文本，不假装认得出。

import * as React from 'react';

import type { ChatMentionRef, ChatRef, ChatSkillRef, RefType } from '@diy-agent/protocol';
import { isRefType } from '@diy-agent/protocol';

import { CiteChip, refTargetOf } from './CiteChip';
import { RequirementRefChip } from './RequirementRefChip';
import { SkillInlineCitation } from './SkillCitation';
import { MentionChip, TaskMentionChip } from './TaskMentionChip';

export interface RefChipProps {
    type: RefType;
    /** 实体 id（ref: 链接与 requirement:/skill/gh/path 有） */
    id?: string;
    /** 裸号（t23 / #R3 / #B2 / @1 这类旧写法只有号） */
    number?: number;
    label: React.ReactNode;
    /** 消息上的统一快照（可选；老消息没有就现查） */
    ref?: ChatRef | undefined;
}

function decodeId(raw: string): string {
    try {
        return decodeURIComponent(raw);
    } catch {
        return raw;
    }
}

/**
 * 从 markdown 链接 href 解出统一引用（u94）：新 `ref:<type>:<id>` + 旧 `mention:` / `requirement:`
 * + remark 插件拆出的中间 scheme（goal/batch/task/gh/path）。不是引用链接 → undefined。
 */
export function refFromHref(href: string | undefined): { type: RefType; id?: string; number?: number } | undefined {
    if (href === undefined) return undefined;
    if (href.startsWith('ref:')) {
        const rest = href.slice('ref:'.length);
        const sep = rest.indexOf(':');
        if (sep <= 0) return undefined;
        const type = rest.slice(0, sep);
        const raw = rest.slice(sep + 1);
        if (!isRefType(type) || raw === '') return undefined;
        return { type, id: decodeId(raw) };
    }
    const mention = /^mention:(task|project):(.+)$/.exec(href);
    if (mention !== null) return { type: mention[1] as RefType, id: decodeId(mention[2] ?? '') };
    const mentionNumber = /^mention:(\d{1,6})$/.exec(href);
    if (mentionNumber !== null) return { type: 'task', number: Number(mentionNumber[1]) };
    const requirement = /^requirement:(.+)$/.exec(href);
    if (requirement !== null) return { type: 'requirement', id: decodeId(requirement[1] ?? '') };
    const target = refTargetOf(href);
    if (target === undefined) return undefined;
    if (target.kind === 'goal') return { type: 'requirement', number: Number(target.value) };
    if (target.kind === 'batch') return { type: 'batch', number: Number(target.value) };
    if (target.kind === 'task') return { type: 'task', number: Number(target.value) };
    if (target.kind === 'gh') return { type: 'gh', id: target.value };
    return { type: 'path', id: target.value };
}

/** 统一引用 chip（u94）：按 type 分派到对应的卡片组件 */
export function RefChip({ type, id, number, label, ref }: RefChipProps): React.JSX.Element {
    // 实体 id：token 有 id 用 token 的；只有号（@1 / #R3 裸文本）但快照里解出了 id 时用快照的
    const entityId = id !== undefined && id !== '' ? id : (ref?.id ?? '');
    if (type === 'task') {
        if (entityId !== '') {
            const numberValue = number ?? ref?.number;
            const mention: ChatMentionRef | undefined =
                ref === undefined && numberValue === undefined
                    ? undefined
                    : {
                          kind: 'task',
                          id: entityId,
                          ...(numberValue === undefined ? {} : { number: numberValue }),
                          ...(ref?.title === undefined ? {} : { title: ref.title }),
                          ...(ref?.status === undefined ? {} : { status: ref.status }),
                      };
            return <MentionChip kind="task" id={entityId} label={label} mention={mention} />;
        }
        if (number !== undefined) return <TaskMentionChip number={number} label={label} />;
        return <>{label}</>;
    }
    if (type === 'project' || type === 'global') {
        if (entityId === '') return <>{label}</>;
        const mention: ChatMentionRef | undefined =
            ref === undefined
                ? undefined
                : {
                      kind: 'project',
                      id: entityId,
                      ...(ref.title === undefined ? {} : { title: ref.title }),
                  };
        return <MentionChip kind={type} id={entityId} label={label} mention={mention} />;
    }
    if (type === 'requirement') {
        if (entityId !== '') return <RequirementRefChip requirementId={entityId} label={label} />;
        const value = number === undefined ? '' : String(number);
        if (value === '') return <>{label}</>;
        return <CiteChip target={{ kind: 'goal', value }} label={label} />;
    }
    if (type === 'batch') {
        const value = number === undefined ? entityId : String(number);
        if (value === '') return <>{label}</>;
        return <CiteChip target={{ kind: 'batch', value }} label={label} />;
    }
    if (type === 'gh') {
        const value = entityId !== '' ? entityId : number === undefined ? '' : String(number);
        if (value === '') return <>{label}</>;
        return <CiteChip target={{ kind: 'gh', value }} label={label} />;
    }
    if (type === 'path') {
        if (entityId === '') return <>{label}</>;
        return <CiteChip target={{ kind: 'path', value: entityId }} label={label} />;
    }
    // skill
    const name = entityId;
    if (name === '') return <>{label}</>;
    const skill: ChatSkillRef = {
        name,
        ...(ref?.desc === undefined ? {} : { desc: ref.desc }),
        ...(ref?.path === undefined ? {} : { path: ref.path }),
        ...(ref?.content === undefined ? {} : { content: ref.content }),
        ...(ref?.source === undefined ? {} : { source: ref.source }),
    };
    return <SkillInlineCitation skill={skill} label={label} />;
}
