// provider.ts —— 把 skills 接到上下文树（`skills` 节点）。
//
// 形状用**结构类型**而不是 import `@diy-agent/context` 的 `ContextProvider`：
// 本包的定位是「纯 IO 的清单收集」，不该为了一个三字段的接口反向依赖上下文包。
// 宿主（diy-app / bot）把它的返回值当 ContextProvider 用，形状对得上即可。

import { createSkillCatalog, type SkillCatalog, type SkillCatalogOptions, type SkillItem } from './catalog.js';

/** 与 `@diy-agent/context` 的 `ContextProvider` 同形（只声明本包用得到的部分） */
export interface SkillsProvider {
    readonly key: 'skills';
    /** 结构说明（进信封的 `help:` 段）；`items` 描述数组元素 */
    readonly help: Record<string, unknown>;
    provide(): readonly SkillItem[];
    /** watcher 事件调它：只置脏，下一次 `provide()` 才重扫（事件风暴不能落到步骤请求上） */
    invalidate(): void;
    /** 底下那个 catalog（宿主自己挂 watch / 取诊断时用） */
    readonly catalog: SkillCatalog;
}

export interface SkillsProviderOptions extends SkillCatalogOptions {
    /** 起点目录（工具执行目录）；`SkillCatalogOptions` 已有，这里只为文档意图重复声明 */
    readonly cwd: string;
    /** 全局技能根（通常是 `~/.agents`） */
    readonly globalRoot?: string;
}

/**
 * 一个 provider：**持有一个 catalog**（2026-12-12 用户裁）。
 *
 * 为什么不再「provide() 里现扫」：上下文变量树每一步都会求值，把 readdir 放在那条路径上
 * 等于把文件系统的抖动记进每一步的延迟。现在 `provide()` 默认是纯内存读；
 * 新鲜度靠「watcher → `invalidate()`」与「`rescanIntervalMs` 到点的下一次读」两条。
 */
export function skillsProvider(opts: SkillsProviderOptions): SkillsProvider {
    const catalog = createSkillCatalog(opts);
    return {
        key: 'skills',
        help: {
            type: 'array',
            desc: '技能清单（空则整节跳过）',
            items: {
                name: { type: 'string', desc: '技能名' },
                desc: { type: 'string', desc: '说明（含触发词）' },
                path: { type: 'string', desc: 'SKILL.md 路径（要看全文就 read 它）' },
            },
        },
        provide: () => catalog.list(),
        invalidate: () => catalog.invalidate(),
        catalog,
    };
}
