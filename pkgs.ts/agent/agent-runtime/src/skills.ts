// skills.ts —— 技能源（可插拔）：从 @diy-agent/skills 的 catalog 派生 AgentSkillProvider。
//
// 纯适配：cwd + 可选 customDirs / globalRoot / bundledRoots → 技能清单与按名取正文。

import { readFileSync } from 'node:fs';

import { createSkillCatalog, readBody } from '@diy-agent/skills';

import type { AgentSkillContent, AgentSkillInfo } from '@diy-agent/agent-protocol';

import type { AgentSkillProvider } from './types';

export interface SkillProviderOptions {
    /** 起点目录（项目 `.agents/skills` 从它向上找） */
    cwd: string;
    /** 额外技能目录（custom 层，rank 250） */
    customDirs?: readonly string[];
    /** 全局技能根（缺省 ~/.agents） */
    globalRoot?: string;
    /** 内置技能目录（缺省 = skills 包自带） */
    bundledRoots?: readonly string[];
    /** 定时重扫间隔（ms；缺省用 catalog 的 30000） */
    rescanIntervalMs?: number;
}

function infoOf(item: ReturnType<ReturnType<typeof createSkillCatalog>['list']>[number]): AgentSkillInfo {
    return {
        name: item.name,
        desc: item.desc,
        source: item.source,
        path: item.path,
        userInvocable: item.invocation.userInvocable,
    };
}

/** 建一个基于 catalog 的技能源（list 只读缓存；load 按需读 SKILL.md 正文） */
export function skillProviderOf(options: SkillProviderOptions): AgentSkillProvider {
    const catalog = createSkillCatalog({
        cwd: options.cwd,
        ...(options.customDirs === undefined ? {} : { customDirs: options.customDirs }),
        ...(options.globalRoot === undefined ? {} : { globalRoot: options.globalRoot }),
        ...(options.bundledRoots === undefined ? {} : { bundledRoots: options.bundledRoots }),
        ...(options.rescanIntervalMs === undefined ? {} : { rescanIntervalMs: options.rescanIntervalMs }),
    });
    return {
        list: () => catalog.list().map(infoOf),
        load(name: string): AgentSkillContent | undefined {
            const item = catalog.get(name);
            if (item === undefined) return undefined;
            let content: string;
            try {
                content = readBody(readFileSync(item.path, 'utf8'));
            } catch (error) {
                content = `（技能文件读不了：${item.path} —— ${error instanceof Error ? error.message : String(error)}）`;
            }
            return { ...infoOf(item), content };
        },
    };
}
