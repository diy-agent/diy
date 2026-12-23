// mentions.tsx —— @ 候选在这层组装：会话状态 → MentionCandidate[]。
//
// 候选计算/补全规则在 chat-core 的 mention.ts（surface 无关：mentionQuery /
// filterMentionCandidates / completeMention / moveActive 全在那里，口头注释就一句
// “两面必须给出同样的候选与同样的补全结果”）；这里只负责"当前实体有哪些 bot"，
// 以及 2026-12-20 起输入框 `@` 也能搜任务（任务名 / 编号）+ 项目（u40：覆盖全部任务 / 项目 bot）。
//
// 两个表面都直接调这些 hook（Astryx 面喂它自己的触发器菜单，shadcn 面喂自己的浮层）——
// 原先还有一层 React context 给 assistant-ui 的模板代码取值，那一面删掉后成了死件。

import { mentionCandidatesOf, type MentionCandidate } from '@diy-agent/chat-core';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { diy2, useBotProfiles, useChats, useStore } from './store';
import {
    entityMentionCandidatesOf,
    globalBotMentionCandidatesOf,
    refMentionCandidatesOf,
} from './taskMentions';
import { useLedgerChange } from './useLedgerChange';
import { useRequirementBatches } from './useRequirementBatches';

export { entityMentionCandidatesOf, mentionLabelOf, projectMentionCandidatesOf, taskMentionCandidatesOf } from './taskMentions';

export type MentionBot = MentionCandidate;

/**
 * 输入框 `@` 的全部候选（u40）：全部任务 bot + 项目 bot（不只当前房间的）。
 *
 * 本房间那个 bot 也在里面（它就是本房任务 / 项目的 bot），选中后形成 chip —— 只是引用。
 */
export function useMentionCandidates(): MentionCandidate[] {
    const chats = useChats();
    const profiles = useBotProfiles();
    return useMemo(
        () => entityMentionCandidatesOf(chats, globalBotMentionCandidatesOf(profiles)),
        [chats, profiles],
    );
}

/** 当前房间自己的 bot 候选（底栏「发给谁」指示器只认它） */
export function useRoomBotMentionCandidates(chatId: string): MentionCandidate[] {
    const shell = useStore();
    const chat = shell.chats.find((entry) => entry.id === chatId);
    const botIds = useMemo(() => (chat === undefined ? [] : [chat.botId]), [chat]);
    return useMemo(() => mentionCandidatesOf(botIds, shell.bots), [botIds, shell.bots]);
}

/** 全量任务候选（输入 `@` 时按查询过滤由 chat-core 的 filterMentionCandidates 做） */
export function useTaskMentionCandidates(): MentionCandidate[] {
    const chats = useChats();
    const profiles = useBotProfiles();
    return useMemo(
        () => entityMentionCandidatesOf(chats, globalBotMentionCandidatesOf(profiles)),
        [chats, profiles],
    );
}

/**
 * `#` 引用候选（u95）：需求 + 批（2026-12-22 批 31 修改要求：任务归 `@`，不再进 `#`）。
 * 需求 / 批按当前房间账本拉一份，**两边都跟着 `ledger.changed` / 重连 `ready` 重拉**：
 * 原来需求只在挂载时（chatId 变化）拉一次 → bot 在会话里写了新需求，`#` 里搜不到，
 * 刷新页面才好（2026-12-23 批 29 / u63 用户报）。
 */
export function useRefCandidates(chatId: string): MentionCandidate[] {
    const { batches } = useRequirementBatches(chatId);
    const [requirements, setRequirements] = useState<
        Array<{ id: string; number: number; requirement: string; status?: string }>
    >([]);
    const aliveRef = useRef(true);
    useEffect(() => {
        aliveRef.current = true;
        return () => {
            aliveRef.current = false;
        };
    }, []);
    const loadRequirements = useCallback((): void => {
        void diy2.requirements
            .list(chatId)
            .then((body) => {
                if (!aliveRef.current) return;
                setRequirements(
                    (body.rows ?? []) as Array<{
                        id: string;
                        number: number;
                        requirement: string;
                        status?: string;
                    }>,
                );
            })
            .catch(() => undefined);
    }, [chatId]);
    useEffect(() => {
        loadRequirements();
    }, [loadRequirements]);
    useLedgerChange(chatId, loadRequirements);
    return useMemo(() => refMentionCandidatesOf(requirements, batches), [requirements, batches]);
}
