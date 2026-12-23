// nav/pinned.tsx —— 内建来源④：被 pin 的任务（侧栏最顶部的「置顶」区）。
//
// 与「历史任务」是**同一种东西的两端**：历史区放已关闭的（翻旧账），置顶区放我天天要看的那几件
// （用户 2026-11-28：像 ChatGPT 那样 pin 到最上面单独一个置顶项里）。两块都是**跨项目**的，
// 所以行上都得写项目名 —— 树里的归属在这里没有位置可依靠。
//
// 位置靠 `order` 而不是改壳：`Sidebar` 只按 order 铺来源，数字最小的在最上面（现在 projects=10）。

import { ChevronDown, ChevronRight, Pin } from 'lucide-react';
import * as React from 'react';

import { ChatRow } from '../components/ChatRow';
import { pinnedTasksOf, visibleInTree, type Chat } from '../model';
import type { NavContext, NavSource } from '../nav';
import { useChats } from '../store';
import { projectNamesOf } from './projects';
import { Button } from '@diy-agent/ui-shadcn';

/**
 * 置顶区里的一支：父任务 + 它的委派子树（子任务随父置顶，缩进挂在父行下面）。
 * 子任务在树里被父任务一起挪走后，只能从这里看到；行本身还是完整任务页。
 */
function renderPinnedTask(
    task: Chat,
    depth: number,
    childrenOf: ReadonlyMap<string, Chat[]>,
    projectNames: ReadonlyMap<string, string>,
    onRequestDelete: (chat: Chat) => void,
): React.ReactNode {
    const projectId = task.projectId;
    const children = (childrenOf.get(task.id) ?? []).filter((child) => visibleInTree(child));
    return (
        <React.Fragment key={task.id}>
            <div className={depth === 0 ? undefined : depth === 1 ? 'ml-4' : 'ml-8'}>
                <ChatRow
                    chat={task}
                    compact={false}
                    // 任务从项目树挪到了这里（去重），归属只能写在行上
                    tag={typeof projectId === 'string' ? projectNames.get(projectId) : undefined}
                    onRequestDelete={onRequestDelete}
                />
            </div>
            {children.map((child) => renderPinnedTask(child, depth + 1, childrenOf, projectNames, onRequestDelete))}
        </React.Fragment>
    );
}

/** 置顶区展开态：默认展开（置顶的意义就是一眼看见；默认收起等于又藏起来了，同历史区） */
const PINNED_OPEN_KEY = 'entity-chat:pinned-open';

function loadPinnedOpen(): boolean {
    try {
        return localStorage.getItem(PINNED_OPEN_KEY) !== 'closed';
    } catch {
        return true;
    }
}

function PinnedBlock({ context }: { context: NavContext }) {
    // 只订阅列表：别的房间来了消息（`lastActivity` 变了）不该让这块重铺 —— 行自己订阅了。
    const chats = useChats();
    // `chats` 引用稳定（只在列表真变时换），所以这份排序只在列表变化时重算
    const pinned = React.useMemo(() => pinnedTasksOf(chats), [chats]);
    // 委派子任务按父任务归组（父任务 pin 时子任务跟着进置顶区，缩进挂在父行下面）
    const childrenOf = React.useMemo(() => {
        const map = new Map<string, Chat[]>();
        for (const chat of chats) {
            const parent = chat.delegatedBy;
            if (parent === undefined) continue;
            const list = map.get(parent);
            if (list === undefined) map.set(parent, [chat]);
            else list.push(chat);
        }
        return map;
    }, [chats]);
    const [pinnedOpen, setPinnedOpen] = React.useState(loadPinnedOpen);
    const togglePinned = React.useCallback(() => {
        setPinnedOpen((current) => {
            const next = !current;
            try {
                localStorage.setItem(PINNED_OPEN_KEY, next ? 'open' : 'closed');
            } catch {
                /* 存储不可用：本次运行仍然生效 */
            }
            return next;
        });
    }, []);

    // 没有 pin 就整块不渲染（与历史区一致）：空分组头只会让人以为「这里坏了」
    if (pinned.length === 0) return null;
    const { open, host } = context;

    // 收起态（rail 56px）：pin 过的东西正是「切得快」的那几个，这里**不折叠**，
    // 直接铺图标行 —— 这也是 pin 最实际的用处。底部一条 border 把它与项目树分开。
    if (!open) {
        return (
            <div className="mb-1 border-b pb-1" data-sidebar-pinned>
                {pinned.map((task) => (
                    <ChatRow key={task.id} chat={task} compact onRequestDelete={host.onRequestDelete} />
                ))}
            </div>
        );
    }

    const projectNames = projectNamesOf(chats);

    return (
        <div className="mb-2 border-b pb-2" data-sidebar-pinned>
            <Button
                variant="ghost"
                size="xs"
                onClick={togglePinned}
                title={pinnedOpen ? '收起置顶' : `展开置顶（${pinned.length}）`}
                aria-expanded={pinnedOpen}
                // 分组折叠标题**不是选中项**（与「历史任务」同款）：ghost Button 自带
                // `aria-expanded:bg-muted`，默认展开就永久套选中底色 → 用 aria-expanded:bg-transparent 盖掉，
                // 展开与否只驱动箭头方向。
                className="h-auto w-full justify-start gap-2 px-2 py-1 text-xs tracking-wide text-sidebar-foreground/70 aria-expanded:bg-transparent aria-expanded:text-sidebar-foreground/70 hover:bg-sidebar-accent/60 hover:text-sidebar-foreground"
            >
                {pinnedOpen ? (
                    <ChevronDown className="size-3 shrink-0" />
                ) : (
                    <ChevronRight className="size-3 shrink-0" />
                )}
                <Pin className="size-3.5 shrink-0" />
                置顶
                <span className="ml-auto rounded-full border px-1.5 text-xs tabular-nums">{pinned.length}</span>
            </Button>
            {pinnedOpen && (
                <div className="mt-0.5">
                    {pinned.map((task) => renderPinnedTask(task, 0, childrenOf, projectNames, host.onRequestDelete))}
                </div>
            )}
        </div>
    );
}

export const pinnedSource: NavSource = {
    id: 'core:pinned',
    render: (context) => <PinnedBlock context={context} />,
};
