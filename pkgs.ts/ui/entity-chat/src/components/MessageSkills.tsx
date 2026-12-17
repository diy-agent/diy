// MessageSkills —— 消息上挂的技能引用（u16 / u64）：默认折叠的附属组件，展开看 path 与正文。
//
// 为什么不做成 chip：用户要「像个挂的信息引用」—— 折叠时只露一行（技能名 + 说明），点开才看
// SKILL.md 的 path 与完整正文（正文是发送时服务端读进结构化字段 `data.skills` 的那份，
// 与模型侧挂载 `vars.mounts['skill:名']` 同一份内容；历史消息不依赖本地文件还在）。
//
// 样式用语义 token + Tailwind 刻度（DESIGN.md），不写 hex / 任意值。

import { ChevronDown, ChevronRight } from 'lucide-react';
import * as React from 'react';

import type { ChatSkillRef } from '@diy-agent/protocol';

function SkillCard({ skill }: { skill: ChatSkillRef }): React.JSX.Element {
    const [open, setOpen] = React.useState(false);
    return (
        <div className="w-full overflow-hidden rounded-lg border bg-muted/40 text-xs">
            <button
                type="button"
                onClick={() => setOpen((value) => !value)}
                aria-expanded={open}
                className="flex w-full items-center gap-1.5 px-2.5 py-1.5 text-left hover:bg-muted"
            >
                {open ? (
                    <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
                ) : (
                    <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" />
                )}
                <span className="shrink-0 rounded bg-primary/10 px-1.5 py-0.5 font-medium text-primary">技能</span>
                <span className="shrink-0 font-medium text-foreground">{skill.name}</span>
                {skill.desc === undefined || skill.desc === '' ? null : (
                    <span className="min-w-0 flex-1 truncate text-muted-foreground">{skill.desc}</span>
                )}
            </button>
            {open ? (
                <div className="space-y-1 border-t px-2.5 py-1.5">
                    {skill.path === undefined ? null : (
                        <div className="break-all font-mono text-muted-foreground">{skill.path}</div>
                    )}
                    <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words font-mono text-xs leading-5 text-foreground">
                        {skill.content ?? '（没有正文内容）'}
                    </pre>
                </div>
            ) : null}
        </div>
    );
}

/** 一条消息的技能引用区；没有时返回 null（不占空间） */
export function MessageSkills({ skills }: { skills?: readonly ChatSkillRef[] }): React.ReactElement | null {
    if (skills === undefined || skills.length === 0) return null;
    return (
        <div className="mb-1 flex w-full max-w-xl flex-col gap-1">
            {skills.map((skill) => (
                <SkillCard key={`${skill.name}:${skill.path ?? ''}`} skill={skill} />
            ))}
        </div>
    );
}
