// skills.tsx —— shadcn 皮肤的技能组件：SkillCitation（聊天里的 /skill:<名> 引用块）与
// SkillList（可用技能清单，可点选插入）。
//
// 纯 props，不依赖 Provider；数据来自 agent-protocol 的 AgentSkillInfo / AgentSkillRef。

import type { ReactNode } from 'react';

import type { AgentSkillInfo, AgentSkillRef } from '@diy-agent/agent-protocol';
import {
    Button,
    InlineCitation,
    InlineCitationCard,
    InlineCitationCardBody,
    InlineCitationCardTrigger,
    cn,
} from '@diy-agent/ui-shadcn';

export interface SkillCitationProps {
    skill: AgentSkillRef;
    /** 显示的文本（缺省 `/skill:<名>`） */
    label?: string;
    className?: string;
}

/** 聊天里的技能引用块：hover / 聚焦弹出信息卡（技能名 / 说明 / 路径 / 正文） */
export function SkillCitation({ skill, label, className }: SkillCitationProps): ReactNode {
    return (
        <InlineCitation>
            <InlineCitationCard>
                <InlineCitationCardTrigger
                    className={cn('mx-0.5 font-mono text-xs font-normal', className)}
                    title={`技能 ${skill.name}`}
                >
                    {label ?? `/skill:${skill.name}`}
                </InlineCitationCardTrigger>
                <InlineCitationCardBody className="flex max-h-96 flex-col gap-1 overflow-auto p-3 text-xs">
                    <div className="font-medium text-foreground">技能 {skill.name}</div>
                    <div className="text-muted-foreground">{skill.desc}</div>
                    {skill.path !== undefined ? (
                        <div className="font-mono text-muted-foreground">{skill.path}</div>
                    ) : null}
                    {skill.content !== undefined && skill.content !== '' ? (
                        <pre className="mt-1 overflow-auto whitespace-pre-wrap rounded bg-muted p-2 font-mono text-xs">
                            {skill.content}
                        </pre>
                    ) : null}
                </InlineCitationCardBody>
            </InlineCitationCard>
        </InlineCitation>
    );
}

export interface SkillListProps {
    skills: readonly AgentSkillInfo[];
    /** 传了才渲染可点按钮（点击给 `/skill:<名>` 文本；缺省只展示） */
    onPick?: (command: string) => void;
    className?: string;
}

/** 可用技能清单（侧栏 / 输入区）：每项名字 + 说明；可选 onPick 插入 `/skill:<名>` */
export function SkillList({ skills, onPick, className }: SkillListProps): ReactNode {
    if (skills.length === 0) {
        return <div className={cn('text-xs text-muted-foreground', className)}>还没有可用技能</div>;
    }
    return (
        <ul className={cn('flex flex-col gap-1', className)} data-skill-list>
            {skills.map((skill) => (
                <li key={skill.name} className="flex flex-col gap-0.5 rounded-lg border border-border px-2 py-1.5 text-xs">
                    <div className="flex items-center gap-2">
                        {onPick !== undefined ? (
                            <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                className="font-mono"
                                onClick={() => onPick(`/skill:${skill.name} `)}
                            >
                                /skill:{skill.name}
                            </Button>
                        ) : (
                            <span className="font-mono font-medium text-foreground">/skill:{skill.name}</span>
                        )}
                        {skill.source !== undefined ? (
                            <span className="text-muted-foreground">{skill.source}</span>
                        ) : null}
                    </div>
                    <div className="text-muted-foreground">{skill.desc}</div>
                </li>
            ))}
        </ul>
    );
}
