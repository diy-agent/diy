// skill-mount.ts —— 技能挂载命名空间（u16）：`skill:<名>` 是挂载层上的第一个业务命名空间。
//
// 正文不再拼进用户消息（旧 `/skill:<名>` 内联展开 = pi 口径）；现在 `/skill:<名>` 只做两件事：
//   ① 把 `skill:<名>` 挂进 context 的 mounts 层（正文随 vars 增量投递、可卸载、跨轮持久）
//   ② 用户消息只留人写的那句话 + 结构化 skills 字段（item.data.skills → UI chip）
//
// 命名空间条目现算（catalog 三源 + 缓存），挂载 id = `skill:${name}`；值 = `<skill name=… location=…>` 块
// （与旧展开同一形态 —— 模型侧读到的仍是带 path / 相对目录说明的技能正文）。

import { readFileSync } from 'node:fs';

import type { MountLayer } from '@diy-agent/context';
import { readBody, type SkillItem } from '@diy-agent/skills';

import { skillCatalogOf } from './system-context';

export const SKILL_NAMESPACE = 'skill';

export function skillMountId(name: string): string {
    return `${SKILL_NAMESPACE}:${name}`;
}

/** 技能正文块（与旧 `/skill:` 展开块逐字同形：name / location / 相对目录 / 正文） */
export function skillBlockOf(item: Pick<SkillItem, 'name' | 'path' | 'baseDir'>): string {
    const body = readBody(readFileSync(item.path, 'utf8'));
    return [
        `<skill name="${item.name}" location="${item.path}">`,
        `相对路径（scripts/、references/）相对这个技能目录：${item.baseDir}`,
        '',
        body,
        '</skill>',
    ].join('\n');
}

export interface SkillNamespaceOptions {
    readonly cwd: string;
    /** 全局 skills 根（缺省 `~/.agents`；与 context skills 节 / skill 工具同一个） */
    readonly skillsRoot: string;
}

/** 把 `skill` 命名空间注册到挂载层；返回注销函数（同名重注册 / 测试用） */
export function registerSkillNamespace(layer: MountLayer, opts: SkillNamespaceOptions): () => void {
    return layer.register(SKILL_NAMESPACE, {
        desc: '技能正文（`/skill:<名>` 或 bot 挂载）：挂载后以 `mounts` 单元进上下文；可挂项 = skills 索引里的技能名',
        entries: () => {
            const fresh = skillCatalogOf(opts.cwd, opts.skillsRoot).list();
            return fresh.map((item) => ({
                key: item.name,
                desc: item.desc,
                read: () => {
                    const current = skillCatalogOf(opts.cwd, opts.skillsRoot).list().find((row) => row.name === item.name) ?? item;
                    try {
                        return skillBlockOf(current);
                    } catch (cause) {
                        // 文件在但读不了（权限 / 正好被删）：说清楚，别让模型对着空块编
                        return `（技能 ${current.name} 的文件读不了：${current.path} —— ${
                            cause instanceof Error ? cause.message : String(cause)
                        }）`;
                    }
                },
            }));
        },
    });
}
