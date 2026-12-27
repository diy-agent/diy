// ComposerBar —— 输入框大框**最底下一行**：上下文 · 模型 · 作业。
//
// 用户 2026-11-24：「把上下文、model 和 job 都放到输入框内部大框框的最下面，和其他 agent 类似」，
// 随后在选型（A 方案）里定了这枚作业 chip 的位置。三个 chip 都**不解释自己是什么** ——
// 它们共处一行、各带图标，本身就是「这轮拿什么、用谁、还有什么在跑」三件事的一览。
//
// 这一层属于**壳**（`App.tsx` 渲染、由两个 surface 摆进各自的 composer 底栏）：
// 模型弹窗 / 上下文压缩的状态都在壳里，surface 不该各长一份。

import * as React from 'react';

import { useChats } from '../store';
import { BotConfigChip } from './BotConfigChip';
import { CacheChip } from './CacheChip';
import { ContextPanel } from './ContextPanel';
import { ChatGoUsageMeter } from './GoUsageMeter';
import type { Chat } from '../model';

export function ComposerBar({
    chat,
    onManageRoles,
    onOpenModelSettings,
    onOpenCompactSettings,
}: {
    chat: Chat;
    onManageRoles?: () => void;
    /** 打开「设置 → 模型」页（缺省模型配置链接） */
    onOpenModelSettings?: () => void;
    /** 打开「设置 → 压缩」页（上下文面板里的入口） */
    onOpenCompactSettings?: () => void;
}) {
    // 受控开合：缓存 chip 点一下也能打开 ContextPanel（压缩面板入口；#240 §6.2）
    const [contextOpen, setContextOpen] = React.useState(false);
    return (
        <div className="flex flex-wrap items-center gap-1.5">
            {/* 底栏不再画「bot 头像 + 名字」（用户 2026-12-09：没啥用，白占地方）——
                「这句话发给谁」看输入框里的 @ 候选：没 @ 就是主 bot，@ 了谁候选里就剩谁。 */}
            <ContextPanel
                chat={chat}
                side="up"
                open={contextOpen}
                onOpenChange={setContextOpen}
                {...(onOpenCompactSettings === undefined ? {} : { onOpenCompactSettings })}
            />
            {/* 缓存剩余时间（#240 §6.2）：点它打开右边的压缩面板 */}
            <CacheChip chat={chat} onOpen={() => setContextOpen(true)} />
            {/* 底栏原来有枚「执行链」按钮（u28）：弹一个小树看这一轮怎么跑的。
                2026-12-11 用户：「顺便把『执行链』这个按钮删掉」—— 区域 tab「执行」就是
                同一份数据（而且能排序、能看详情），底栏这枚是重复入口，白占一格。 */}
            {/* u68：原底栏花费 chip 与标题栏金额合并为多 tab 面板（CostPanel，当前会话 / 全部会话 / 全局助手）。 */}
            <BotConfigChip
                chat={chat}
                onManageRoles={onManageRoles}
                {...(onOpenModelSettings === undefined ? {} : { onOpenModelSettings })}
            />
            {/* opencode-go 套餐限额：当前模型不走 opencode-go 时它自己不画（#240 调研 §3.B） */}
            <ChatGoUsageMeter chat={chat} />
            {/* u67：底栏「后台任务」chip 与标题栏那颗合并成标题栏唯一入口（JobsPanel，可按当前/全部会话过滤）——
                这里不再重复画一份。 */}
            {/* 「全部停止」已删（2026-12-15 用户：chat 已消除，暂时不要这个概念）——
                停止仍走各自那一轮底行的单停。 */}
        </div>
    );
}

/**
 * 按 **chatId** 画同一份底栏（2026-12-12）。
 *
 * 为什么需要它：`ComposerBar` 一直由壳按「当前选中的房间」画（`App.tsx`）。工作流页的对话
 * 是**别人家的房间**（run 的房间，不是选中房间），于是它的输入框底栏一直是空的 ——
 * 同一个对话，在任务页有「上下文 / 花费 / 模型 / 作业」，在工作流页什么都没有（用户
 * 2026-12-12：「执行中的底栏显示不统一」）。
 *
 * 不复制一份 chips：房间从 store 按 id 取，取到就交给同一个 `ComposerBar`。
 * 取不到（房间还没进列表）时什么都不画 —— 空底栏比一排「0 / —」诚实。
 */
export function ComposerBarForChat({
    chatId,
    onManageRoles,
    onOpenModelSettings,
    onOpenCompactSettings,
}: {
    chatId: string;
    onManageRoles?: () => void;
    onOpenModelSettings?: () => void;
    onOpenCompactSettings?: () => void;
}) {
    const chat = useChats().find((item) => item.id === chatId);
    if (chat === undefined) return null;
    return (
        <ComposerBar
            chat={chat}
            {...(onManageRoles === undefined ? {} : { onManageRoles })}
            {...(onOpenModelSettings === undefined ? {} : { onOpenModelSettings })}
            {...(onOpenCompactSettings === undefined ? {} : { onOpenCompactSettings })}
        />
    );
}
