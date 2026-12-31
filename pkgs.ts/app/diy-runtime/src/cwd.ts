// cwd.ts —— 房间的 cwd（工具默认目录）怎么算：纯函数，宿主只喂数据。
//
// 为什么从 `app.ts` 抽出来：`app.ts` 的 `store` / `config` 是模块级可变量，
// 函数在文件里就只能靠起整套服务来测。而这条回退链**顺序本身就是语义**
// （谁优先谁靠后，改动一次就会让一批房间换目录），必须能被单测钉住。
//
// 抽出来只做一件事：把「按什么顺序问」与「问谁」分开 —— 这里只写顺序，
// 数据由 deps 给（真实现是 store 点查，测试是字面量）。

import { homedir } from 'node:os';
import { join } from 'node:path';

import type { Chat } from '@diy-agent/protocol';

import { isDirPath } from './worktree';

/** 算 cwd 需要的全部外部数据（都是点查，不含遍历） */
export interface CwdDeps {
    /**
     * 进程启动目录（`sha.sh lab` 是在哪个目录起的）。
     *
     * 只当**兜底**：2026-12-08 用户裁「项目目录优先」之后，它排在项目/任务目录之后。
     * 空串 = 没有（发布形态 / 测试）。
     */
    launchDir?: string;
    /** 读一个房间的 `data`（工作流房要拿 owner 的房间目录） */
    botData: (chatId: string) => { readonly data: Record<string, unknown> } | undefined;
    /** 项目目录（`projects.dir`） */
    projectDir: (projectId: string) => string | undefined;
    /** 任务的工作目录（`tasks.dir`） */
    taskDir: (workId: string) => string | undefined;
    /**
     * 这个房间所属 Work 的**最新**既有 worktree（2026-12-31，Work #304 u2）。
     * 入参 = 项目仓库目录；不传 = 不解析 worktree。
     */
    worktreeOf?: (projectDir: string) => string | undefined;
    /** 目录存在判定（缺省真 statSync；纯函数测试里可注入） */
    isDir?: (dir: string) => boolean;
}

/** 一个房间的现行工作目录 + 状态备注（2026-12-31，Work #304 u2） */
export interface CwdInfo {
    readonly path: string;
    /** 回退 / 缺失原因（正常 = 空串） */
    readonly note: string;
    /** 是否从被指定的目录回退到了别处 */
    readonly isFallback: boolean;
}

/** `~/x` → 真的家目录；其它原样。 */
export function expandHome(dir: string): string {
    return dir.startsWith('~/') ? join(homedir(), dir.slice(2)) : dir;
}

/** 从 `data` 里取一个非空字符串（空串 / 非字符串 = 没有） */
function textOf(data: Record<string, unknown>, key: string): string {
    const value = data[key];
    return typeof value === 'string' && value !== '' ? value : '';
}

/**
 * 房间的工具默认目录。
 *
 * 回退链（**2026-12-08 用户裁「项目目录优先」后的顺序**）：
 *
 *   ① 房间自己的 `data.dir` —— 人显式指定的，永远第一；
 *   ② 工作流房 → 所属 project / task 的目录；
 *   ③ 其它房（任务房 / 项目房）→ 父项目目录；
 *   ④ 兜底 → 进程启动目录（`config.workDir`）。
 *
 * ④ 从第 ② 位挪到最后，是用户 2026-12-08 的原话「项目目录优先」。
 * 代价是明知的：2026-12-05 那条「在哪个目录起的 lab，bot 就在那个目录干活」
 * （worktree 里起的 lab 自动落到那个 worktree）**不再成立** —— 一个 lab 同时服务
 * 多个仓的 run 时，进程级目录本来就没法按 run 区分（原注释自己写着这个局限）。
 * 补偿在工具层：`bash({ cwd })`（#788）让 bot 当场指定目录，不再靠默认值猜。
 */
export function cwdOfChat(spec: Chat, deps: CwdDeps): string | undefined {
    // ① 房间自己指定的
    const own = textOf(spec.data, 'dir');
    if (own !== '') return expandHome(own);


    // ③ 父项目目录。查库而不是查已激活的 actor：父项目可能没被激活（2026-12-08 懒建）
    const projectId = textOf(spec.data, 'projectId');
    if (projectId !== '') {
        const dir = deps.projectDir(projectId) ?? '';
        if (dir !== '') return expandHome(dir);
    }

    // ④ 兜底：进程启动目录
    const launch = deps.launchDir ?? '';
    return launch !== '' ? expandHome(launch) : undefined;
}

/**
 * 带「目录存在性」的 cwd 解析（2026-12-31，Work #304 u2）。
 *
 * 与 `cwdOfChat` 的回退链顺序一致，但多三件事：
 *   ① **Work 的最新 worktree 优先于不存在的旧目录** —— worktree 改名 / 删除后，
 *      自动跟到项目下 `<number>-*` 的最新 worktree（不用手写绝对路径）；
 *   ② 指定的目录不存在且没有可用回退时，note 明确写「目录不存在：<路径>」
 *      （上下文据此把死目录标出来，worker 不会再用相对路径撞 ENOENT）；
 *   ③ 回退到项目目录 / 启动目录时 isFallback = true，note 说明回退原因。
 *
 * 项目 / 启动目录本身不存在时也标「目录不存在」（真实目录检查用 isDir，可注入）。
 */
export function cwdInfoOfChat(spec: Chat, deps: CwdDeps): CwdInfo | undefined {
    const isDir = deps.isDir ?? isDirPath;
    const ownRaw = textOf(spec.data, 'dir');
    const own = ownRaw === '' ? undefined : expandHome(ownRaw);
    const projectId = textOf(spec.data, 'projectId');
    const projectRaw = projectId === '' ? '' : (deps.projectDir(projectId) ?? '');
    const projectDir = projectRaw === '' ? undefined : expandHome(projectRaw);

    // ① 指定目录真存在 → 尊重它（人显式指定的目录优先）
    if (own !== undefined && isDir(own)) return { path: own, note: '', isFallback: false };

    // ② 指定目录没写 / 已不存在 → 跟到该 Work 最新的 worktree（`<number>-*`）
    const latest = projectDir !== undefined ? deps.worktreeOf?.(projectDir) : undefined;
    if (latest !== undefined && isDir(latest)) {
        return {
            path: latest,
            note: own === undefined ? '' : `目录不存在：${own}（已随最新 worktree 更新）`,
            isFallback: own !== undefined,
        };
    }

    // ③ 指定目录已不存在且没有可用 worktree → 回退项目目录（存在的话）
    if (own !== undefined) {
        if (projectDir !== undefined && isDir(projectDir)) {
            return { path: projectDir, note: `目录不存在：${own}（已回退到项目目录）`, isFallback: true };
        }
        return { path: own, note: `目录不存在：${own}`, isFallback: false };
    }

    // ④ 项目目录
    if (projectDir !== undefined) {
        return { path: projectDir, note: isDir(projectDir) ? '' : `目录不存在：${projectDir}`, isFallback: false };
    }

    // ⑤ 兜底：进程启动目录
    const launch = deps.launchDir === undefined || deps.launchDir === '' ? undefined : expandHome(deps.launchDir);
    if (launch === undefined) return undefined;
    return { path: launch, note: isDir(launch) ? '' : `目录不存在：${launch}`, isFallback: true };
}
