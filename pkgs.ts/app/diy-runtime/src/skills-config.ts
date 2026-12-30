// skills-config.ts —— 项目自定义技能目录（custom 层，rank 300）的配置读取。
//
// 配置位置：`<项目目录>/diy.yaml` 的 `skills.customDirs`（字符串数组）：
//
// ```yaml
// skills:
//   customDirs:
//     - ./skills        # 相对路径按项目目录解析
//     - ~/my-skills     # 支持 ~
// ```
//
// 另外 app 自己若有 `apps/diy/skills` 目录（随 app 发布 / 开发期）也算 custom 目录，
// 排在最前（与 diy.yaml 配的合并去重）。diy 宿主、上下文 skills 节、`skill` 工具、
// 技能挂载层、宿主 skills.list / watch 都读这一份，避免各处分叉。
//
// 设计见 dev 仓 docs/plans/2026-12-30-skills-custom-chain.md（2026-12-30 用户裁定 custom+chain）。

import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';

import { load as loadYaml } from 'js-yaml';

/** 项目配置文件名（相对项目目录） */
export const DIY_YAML_FILE = 'diy.yaml';

/** `~/x` / `~` → 家目录；其它原样 */
function expandHome(dir: string): string {
    if (dir === '~') return homedir();
    if (dir.startsWith('~/')) return join(homedir(), dir.slice(2));
    return dir;
}

/** 一条配置里的目录 → 绝对路径（`~` 展开；相对路径按项目目录解析） */
function resolveCustomDir(projectDir: string, raw: string): string {
    const expanded = expandHome(raw.trim());
    if (expanded === '') return '';
    if (isAbsolute(expanded)) return resolve(expanded);
    return resolve(projectDir, expanded);
}

// 读文件的短缓存（按路径 + mtimeMs + size）：每步都要问一次，避免无谓读盘
const cache = new Map<string, { stamp: string; dirs: readonly string[] }>();

function readYamlCustomDirs(projectDir: string): readonly string[] {
    const file = join(projectDir, DIY_YAML_FILE);
    let stamp: string;
    try {
        const st = statSync(file);
        stamp = `${st.mtimeMs}:${st.size}`;
    } catch {
        return [];
    }
    const hit = cache.get(file);
    if (hit !== undefined && hit.stamp === stamp) return hit.dirs;
    let dirs: string[] = [];
    try {
        const doc = loadYaml(readFileSync(file, 'utf8')) as unknown;
        if (doc !== null && typeof doc === 'object') {
            const skills = (doc as { skills?: unknown }).skills;
            if (skills !== null && typeof skills === 'object') {
                const raw = (skills as { customDirs?: unknown }).customDirs;
                if (Array.isArray(raw)) {
                    dirs = raw
                        .filter((item): item is string => typeof item === 'string')
                        .map((item) => resolveCustomDir(projectDir, item))
                        .filter((dir) => dir !== '');
                }
            }
        }
    } catch {
        dirs = [];
    }
    cache.set(file, { stamp, dirs });
    return dirs;
}

/**
 * 某个项目 / 房间目录的 custom 技能目录（rank 300）列表。
 *
 * @param projectDir 项目 / 任务目录（绝对路径或 `~/…`）
 * @param appSkillsDir 可选的 app 自带技能目录（如 `<appRoot>/skills`；存在才加入，排最前）
 */
export function customSkillDirsOf(projectDir: string, appSkillsDir?: string): string[] {
    const base = projectDir === '' ? '' : expandHome(projectDir);
    const out: string[] = [];
    if (appSkillsDir !== undefined && appSkillsDir !== '' && existsSync(appSkillsDir)) {
        out.push(resolve(appSkillsDir));
    }
    if (base !== '') {
        for (const dir of readYamlCustomDirs(base)) {
            if (!out.includes(dir)) out.push(dir);
        }
    }
    return out;
}
