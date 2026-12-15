// composerMentions —— 「输入框里现在 @ 了谁」的壳层通道（2026-12-04）。
//
// 为什么要一个通道：输入框在 surface 里（`Composer`），而它底栏那行（`ComposerBar`：
// 上下文 / 花费 / 模型 / 作业）在壳层。工作流 room 是多 bot，人要先看见「这句话发给谁」，
// 指示器就得摆在底栏 —— 但它的事实（当前 @ 了谁）只在输入框里。
//
// 形态照 originLocate 的做法：模块级、按房间、用完即焚。**不是**聊天记录的一部分，
// 也不进 URL —— 它只是「你现在在跟谁说话」的瞬时视图。

import * as React from 'react';

const mentions = new Map<string, readonly string[]>();
const listeners = new Map<string, Set<() => void>>();
const EMPTY: readonly string[] = [];

function notify(chatId: string): void {
    for (const listener of listeners.get(chatId) ?? []) listener();
}

/**
 * 从输入文本里解析出**已 @ 的 bot 名**（只认候选里存在的名字，顺序按出现先后去重）。
 * 规则与 @ 补全同源：行首或空白后的 `@`，名字到空白为止。
 */
export function mentionNamesOf(text: string, candidates: readonly { name: string }[]): readonly string[] {
    const known = new Set(candidates.map((candidate) => candidate.name));
    const out: string[] = [];
    for (const match of text.matchAll(/(?:^|\s)@([^\s@,，。.]+)/g)) {
        const name = match[1];
        if (name !== undefined && known.has(name) && !out.includes(name)) out.push(name);
    }
    return out;
}

/** 同上，但返回 **bot id**（界面按 id 取模型 / 花费 / 上下文，名字只是显示用） */
export function mentionIdsOf(
    text: string,
    candidates: readonly { id: string; name: string }[],
): readonly string[] {
    const byName = new Map(candidates.map((candidate) => [candidate.name, candidate.id] as const));
    const out: string[] = [];
    for (const name of mentionNamesOf(text, candidates)) {
        const id = byName.get(name);
        if (id !== undefined && !out.includes(id)) out.push(id);
    }
    return out;
}

/** 输入框内容变了：把解析出的 bot 名记下来（空数组 = 没有 @，回到主 bot） */
export function setComposerMentions(chatId: string, names: readonly string[]): void {
    const previous = mentions.get(chatId) ?? EMPTY;
    const same = previous.length === names.length && previous.every((name, index) => name === names[index]);
    if (same) return;
    if (names.length === 0) mentions.delete(chatId);
    else mentions.set(chatId, names);
    notify(chatId);
}

export function composerMentionsOf(chatId: string): readonly string[] {
    return mentions.get(chatId) ?? EMPTY;
}

export function useComposerMentions(chatId: string): readonly string[] {
    const subscribe = React.useCallback(
        (listener: () => void) => {
            const set = listeners.get(chatId) ?? new Set();
            set.add(listener);
            listeners.set(chatId, set);
            return () => {
                set.delete(listener);
                if (set.size === 0) listeners.delete(chatId);
            };
        },
        [chatId],
    );
    return React.useSyncExternalStore(
        subscribe,
        () => composerMentionsOf(chatId),
        () => composerMentionsOf(chatId),
    );
}
