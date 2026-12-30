// skills.ts —— 技能清单（输入框 `+` 菜单与 `/skill:<名>` 补全共用的一份）。
//
// 为什么走 RPC、而不是前端自己扫：技能是**跟 cwd 走**的 —— 项目 `.agents/skills`、
// 全局 `~/.agents/skills`、diy 内置（随 npm 包发布）等来源，项目层 chain 还随任务目录变；
// 而浏览器拿不到文件系统，也拿不到「这个房间的 cwd 是哪」。
//
// 为什么只在挂载 / 事件时拉：补全是**每敲一个字符**都要过滤 —— 过滤在本地做，
// 网络只走一发（同一房间的多次挂载共用这份缓存）。
// 新鲜度（u79）：服务端 watch 技能目录，变化时发房间事件 `skills.changed`；
// 这里订阅到就重拉（重连 `ready` 也补拉一次），新建 / 改名不用刷新页面。

import * as React from 'react';

import { diy } from './store';
export { skillCommand } from '@diy-agent/agent-ui-shadcn';

/** 一条技能（`skills.list` 的回包行；正文不在这条路上） */
export interface SkillRow {
    readonly name: string;
    readonly desc: string;
    /** 来自哪一层：`project`（chain 逐级）/ `global` / `custom` / `bundled` */
    readonly source: string;
    /** SKILL.md 绝对路径（界面上只用来做 tooltip，不展示全文） */
    readonly path: string;
    /** 能不能由用户这样调（`user-invocable`）：清单本来只回 true 的，留着是为了将来做「隐藏技能」开关 */
    readonly userInvocable: boolean;
}

/** chatId → 清单。按房间缓存：不同房间的 cwd 不同，清单本来就不同。 */
const cache = new Map<string, readonly SkillRow[]>();
/** chatId → 正在拉的请求（同房间多处挂载 / 连续事件不重复发） */
const pending = new Map<string, Promise<readonly SkillRow[]>>();

/** 测试 / 运维：让下一次 `useSkills` 重新拉（`npx skills add` 之后不必刷新页面也能试） */
export function clearSkillsCache(): void {
    cache.clear();
    pending.clear();
}

function refreshSkills(chatId: string): Promise<readonly SkillRow[]> {
    const inflight = pending.get(chatId);
    if (inflight !== undefined) return inflight;
    // 传输可能没有 skills 面（dev "?mock=1" 的内存 MockChatClient）—— 没有就返回空（不炸输入区）
    const skillsApi = (diy as { skills?: { list(input: { chatId: string }): Promise<unknown> } }).skills;
    if (skillsApi === undefined) return Promise.resolve([]);
    const request = skillsApi
        .list({ chatId })
        .then((result) => {
            const list = ((result as { rows?: unknown[] }).rows ?? []) as SkillRow[];
            cache.set(chatId, list);
            return list;
        })
        .catch((error: unknown) => {
            // 有旧清单就保留它（重拉失败不抹掉已经能用的那份）；没有就 reject，让调用方退避重试
            //（2026-12-23 批 29 / u63：拉挂一次就一直空清单、只能刷新页面才好）
            const cached = cache.get(chatId);
            if (cached !== undefined) return cached;
            throw error;
        })
        .finally(() => {
            pending.delete(chatId);
        });
    pending.set(chatId, request);
    return request;
}

/**
 * 这个房间能用的技能。
 *
 * 拿不到就返回空数组（不抛）：技能是**锦上添花**的那半个输入框，
 * 它挂了不该让整条输入区炸掉。
 * 服务端广播 `skills.changed`（目录 watch）/ 重连 `ready` 时丢缓存重拉（u79）。
 */
export function useSkills(chatId: string | undefined): readonly SkillRow[] {
    const [rows, setRows] = React.useState<readonly SkillRow[]>(() =>
        chatId === undefined ? [] : (cache.get(chatId) ?? []),
    );
    React.useEffect(() => {
        if (chatId === undefined) {
            setRows([]);
            return;
        }
        let alive = true;
        let retryTimer: ReturnType<typeof setTimeout> | undefined;
        let attempt = 0;
        const scheduleRetry = (): void => {
            if (!alive || retryTimer !== undefined) return;
            attempt += 1;
            const wait = Math.min(30_000, 1_000 * 2 ** Math.min(attempt - 1, 5));
            retryTimer = setTimeout(() => {
                retryTimer = undefined;
                load();
            }, wait);
        };
        const load = (): void => {
            const hit = cache.get(chatId);
            if (hit !== undefined) {
                setRows(hit);
                return;
            }
            void refreshSkills(chatId).then(
                (list) => {
                    attempt = 0;
                    if (alive) setRows(list);
                },
                // 拉失败（后端重启 / 连接刚断）：空清单不是终态 —— 退避重试，别等刷新页面
                () => scheduleRetry(),
            );
        };
        load();
        const off = diy.watch?.(chatId, (event) => {
            if (event.kind !== 'skills.changed' && event.kind !== 'ready') return;
            // 不先删 cache：拉失败时保留旧清单（refreshSkills 的 catch 返回它）
            void refreshSkills(chatId).then(
                (list) => {
                    if (alive) setRows(list);
                },
                () => undefined,
            );
        });
        return () => {
            alive = false;
            off?.();
            if (retryTimer !== undefined) clearTimeout(retryTimer);
        };
    }, [chatId]);
    return rows;
}

/**
 * 一条技能对应的**命令文本**（插进输入框的那串）。
 *
 * 为什么一处定义：`+` 菜单与斜杠补全插的是同一个东西 —— 两处各拼一遍必然有一天对不上
 * （服务端认的是 `/skill:<名>`，多一个空格或少一个冒号就是「未知命令」）。
 */
