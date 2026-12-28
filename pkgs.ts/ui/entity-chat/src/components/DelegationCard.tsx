// DelegationCard.tsx —— 任务页「委派关系」：这个任务被谁委派、它又派出了哪些子任务。
//
// 侧栏早在 #1248 就把子任务缩进挂在父任务行下了；但**点开任务页之后**看不出从属
// （2026-12-24 上线体检发现：任务页既看不出它被谁委派，也列不出它派出的子任务 ——
// 「侧栏与任务页都能互相跳」只落了前一半）。这里补上这一块，两边都能点进去。
//
// 真源是 `chat.list` 的归拢投影 `delegatedBy`（子任务 → 父任务 id，来自 work_links
// kind='delegates'）；父任务那一侧由同一份 chats 反查，不另开一条接口。
// 没有父子关系的房间（普通任务 / 项目 / 未知类型）整块不渲染 —— 不白占一行。
import * as React from 'react';

import { formatAddress, entityAddressOf } from '../address';
import { chatTitle, taskNumberOf, type Chat } from '../model';
import { actions, useChats, useWorks } from '../store';
import { isPlainLeftClick } from './link';

/** 一行可点的任务引用：`@编号 标题`（编号是认人的那个字段，标题会重名 / 被改） */
function TaskLink({ chat }: { chat: Chat }) {
    const number = taskNumberOf(chat);
    return (
        <a
            href={formatAddress(entityAddressOf(chat))}
            onClick={(event) => {
                if (!isPlainLeftClick(event)) return;
                event.preventDefault();
                actions.select(chat.id);
            }}
            title={`${number === undefined ? '' : `@${String(number)} `}${chatTitle(chat)}`}
            className="max-w-full min-w-0 truncate rounded-sm px-1 py-0.5 text-left text-foreground hover:bg-muted"
        >
            {number !== undefined && (
                <span className="mr-1 text-xs tabular-nums text-muted-foreground">@{number}</span>
            )}
            {chatTitle(chat)}
        </a>
    );
}

export function DelegationCard({ chat }: { chat: Chat }) {
    const chats = useChats();
    const works = useWorks();
    // 批 11 / u43：委派关系挂在 Work 上（works 里），chats 兜旧数据
    const all = [...works, ...chats];
    const parentId = chat.delegatedBy;
    // 父任务不在列表里（已删 / 未加载）时仍说清它是子任务，但不编名字
    const parent = parentId === undefined ? undefined : all.find((item) => item.id === parentId);
    const children = all.filter((item) => item.delegatedBy === chat.id);
    if (parentId === undefined && children.length === 0) return null;
    return (
        <div
            data-delegation-card
            className="mx-2 mt-2 flex min-w-0 flex-col gap-1 rounded-md border border-border bg-muted/50 p-1.5 text-xs"
        >
            {parentId !== undefined && (
                <div className="flex min-w-0 items-center gap-1 text-muted-foreground">
                    <span className="shrink-0">委派自</span>
                    {parent === undefined ? (
                        <span className="truncate text-muted-foreground/70">{parentId}</span>
                    ) : (
                        <TaskLink chat={parent} />
                    )}
                </div>
            )}
            {children.length > 0 && (
                <div className="flex min-w-0 flex-col gap-0.5">
                    <span className="text-muted-foreground">派出的子任务 {children.length}</span>
                    <div className="flex min-w-0 flex-col items-start">
                        {children.map((child) => (
                            <TaskLink key={child.id} chat={child} />
                        ))}
                    </div>
                </div>
            )}
        </div>
    );
}
