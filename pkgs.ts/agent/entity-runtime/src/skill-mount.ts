// skill-mount.ts —— 技能挂载命名空间（u16）：`skill:<名>` 是挂载层上的第一个业务命名空间。
//
// 正文不再拼进用户消息（旧 `/skill:<名>` 内联展开 = pi 口径）；现在 `/skill:<名>` 只做两件事：
//   ① 把 `skill:<名>` 挂进 context 的 mounts 层（正文随 vars 增量投递、可卸载、跨轮持久）
//   ② 用户消息保留原文 + 结构化 skills 字段（item.data.skills → UI 折叠附属组件）
//
// 命名空间条目现算（catalog 各层 + 缓存），挂载 id = `skill:${name}`；值 = 纯结构化的
// `{ path, dir, content }`（不再把 `<skill name=… location=…>` XML 块嵌进 YAML）。

import { readFileSync } from 'node:fs';

import type { MountLayer } from '@diy-agent/context';
import { readBody, type SkillItem } from '@diy-agent/skills';

import { skillCatalogOf } from './system-context';

export const SKILL_NAMESPACE = 'skill';

export function skillMountId(name: string): string {
    return `${SKILL_NAMESPACE}:${name}`;
}

/** 技能挂载值：纯 YAML 结构化字段（path = SKILL.md 位置；dir = 相对资源基准目录；content = 正文去 frontmatter） */
export interface SkillMountValue {
    readonly path: string;
    readonly dir: string;
    readonly content: string;
}

export function skillValueOf(item: Pick<SkillItem, 'path' | 'baseDir'>): SkillMountValue {
    return { path: item.path, dir: item.baseDir, content: readBody(readFileSync(item.path, 'utf8')) };
}

export interface SkillNamespaceOptions {
    readonly cwd: string;
    /** 全局 skills 根（缺省 `~/.agents`；与 context skills 节 / skill 工具同一个） */
    readonly skillsRoot: string;
    /** custom 技能目录（rank 300；与 context skills 节 / skill 工具同一个） */
    readonly customDirs?: readonly string[];
}

/** 把 `skill` 命名空间注册到挂载层；返回注销函数（同名重注册 / 测试用） */
export function registerSkillNamespace(layer: MountLayer, opts: SkillNamespaceOptions): () => void {
    return layer.register(SKILL_NAMESPACE, {
        desc: '技能正文（`/skill:<名>` 或 bot 挂载）：挂载后以 `mounts` 单元进上下文；可挂项 = skills 索引里的技能名',
        entries: () => {
            const fresh = skillCatalogOf(opts.cwd, opts.skillsRoot, opts.customDirs).list();
            return fresh.map((item) => ({
                key: item.name,
                desc: item.desc,
                // frontmatter `auto-mount: true` ⇒ 注册后默认自动挂上（Work #325 u2）
                ...(item.autoMount ? { autoMount: true } : {}),
                read: () => {
                    const current =
                        skillCatalogOf(opts.cwd, opts.skillsRoot, opts.customDirs)
                            .list()
                            .find((row) => row.name === item.name) ?? item;
                    try {
                        return skillValueOf(current);
                    } catch (cause) {
                        // 文件在但读不了（权限 / 正好被删）：说清楚，别让模型对着空块编
                        return {
                            path: current.path,
                            dir: current.baseDir,
                            content: `（技能文件读不了：${current.path} —— ${
                                cause instanceof Error ? cause.message : String(cause)
                            }）`,
                        } satisfies SkillMountValue;
                    }
                },
            }));
        },
    });
}
