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

import type { Room } from '@diy-agent/entity-runtime';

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
    roomData: (roomId: string) => { readonly data: Record<string, unknown> } | undefined;
    /** 项目目录（`projects.workspace`） */
    projectDir: (projectId: string) => string | undefined;
    /** 任务的工作目录（`tasks.workspace`） */
    taskDir: (taskId: string) => string | undefined;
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
export function cwdOfRoom(spec: Room, deps: CwdDeps): string | undefined {
    // ① 房间自己指定的
    const own = textOf(spec.data, 'dir');
    if (own !== '') return expandHome(own);

    // ② 工作流房：先看 owner（task | project），再退回老字段 taskId
    if (spec.type === 'workflow') {
        const ownerType = textOf(spec.data, 'ownerType');
        const ownerId = textOf(spec.data, 'ownerId');
        if (ownerType === 'project' && ownerId !== '') {
            const project = deps.roomData(ownerId);
            const dir = project === undefined ? '' : textOf(project.data, 'dir');
            if (dir !== '') return expandHome(dir);
        }
        const taskId = ownerId !== '' ? ownerId : textOf(spec.data, 'taskId');
        if (taskId !== '') {
            const dir = deps.taskDir(taskId) ?? '';
            if (dir !== '') return expandHome(dir);
        }
    }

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
