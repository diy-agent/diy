// skills.ts —— 技能清单（输入框 `+` 菜单与 `/skill:<名>` 补全共用的一份）。
//
// 为什么走 RPC、而不是前端自己扫：技能是**跟 cwd 走**的 —— 项目 `.agents/skills`、
// diy 内置（随 npm 包发布）、全局 `~/.agents/skills` 三源，项目那层还随任务目录变；
// 而浏览器拿不到文件系统，也拿不到「这个房间的 cwd 是哪」。
//
// 为什么只拉一次：清单半分钟都未必变一次，而补全是**每敲一个字符**都要过滤 ——
// 过滤在本地做，网络只走一发（同一房间的多次挂载共用这份缓存）。

import * as React from 'react';

import { diy2 } from './store';

/** 一条技能（`skills.list` 的回包行；正文不在这条路上） */
export interface SkillRow {
    readonly name: string;
    readonly desc: string;
    /** 来自哪一层：`project` / `bundled` / `custom` / `global` */
    readonly source: string;
    /** SKILL.md 绝对路径（界面上只用来做 tooltip，不展示全文） */
    readonly path: string;
    /** 能不能由用户这样调（`user-invocable`）：清单本来只回 true 的，留着是为了将来做「隐藏技能」开关 */
    readonly userInvocable: boolean;
}

/** chatId → 清单。按房间缓存：不同房间的 cwd 不同，清单本来就不同。 */
const cache = new Map<string, readonly SkillRow[]>();

/** 测试 / 运维：让下一次 `useSkills` 重新拉（`npx skills add` 之后不必刷新页面也能试） */
export function clearSkillsCache(): void {
    cache.clear();
}

/**
 * 这个房间能用的技能。
 *
 * 拿不到就返回空数组（不抛）：技能是**锦上添花**的那半个输入框，
 * 它挂了不该让整条输入区炸掉。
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
        const hit = cache.get(chatId);
        if (hit !== undefined) {
            setRows(hit);
            return;
        }
        // 传输可能没有 skills 面（dev "?mock=1" 的内存 MockChatClient）—— 没有就返回空（不炸输入区）
        const skillsApi = (diy2 as { skills?: { list(input: { chatId: string }): Promise<unknown> } }).skills;
        if (skillsApi === undefined) {
            setRows([]);
            return;
        }
        let alive = true;
        void skillsApi
            .list({ chatId })
            .then((result) => {
                const list = ((result as { rows?: unknown[] }).rows ?? []) as SkillRow[];
                cache.set(chatId, list);
                if (alive) setRows(list);
            })
            .catch(() => undefined);
        return () => {
            alive = false;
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
export function skillCommand(name: string): string {
    return `/skill:${name} `;
}
