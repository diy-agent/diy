// jobs.ts —— 后台作业（`@diy-agent/jobs`）在 diy2 这一侧的接线。
//
// 账本、判活、tail、四态、`job` 工具面全在内核（`@diy-agent/jobs/node`）；
// 本文件只回答两件内核不知道的事：
//   1. **一条 run 是谁起的** —— 归属串 `<chatId>#<botId>`（房间 / 成员都是 diy2 的概念）；
//   2. **收口之后叫醒谁** —— 内核只把 `JobDoneEvent` 交出来，路由回房间是宿主的事。
//
// 没有房间身份（CLI / 单测自己 new 的账本）时 `taskUri` 对不上，`parseJobOwner` 返回
// undefined ⇒ 静默收口，不会误唤醒任何东西。

import type { NotifyItem } from '@diy-agent/context/envelope';
import { MAX_RUNS, RunRegistry, type JobDoneEvent } from '@diy-agent/jobs/node';

import type { JobNotice } from '@diy-agent/protocol';

/** 归属串的分隔符：chatId 里不会有 `#`（id 是 uuid / `proj:xxx` 这类） */
const SEP = '#';

export interface JobOwner {
    chatId: string;
    botId: string;
}

/**
 * `job-done` 的 notify 信封 → 条目上的结构化事实（`Item.data.job`）。
 *
 * 只搬**排障要用**的几项，`text` 不重复带（条目自己的 `data.text` 就是它）。
 * 缺 `run` 的信封不算 job-done（老宿主 / 别的 kind）：返回 undefined，界面退回分隔线。
 */
export function jobNoticeOf(notify: NotifyItem): JobNotice | undefined {
    if (notify.kind !== 'job-done' || notify.run === undefined) return undefined;
    return {
        run: notify.run,
        state: notify.state ?? 'exited',
        ...(notify.exitCode === undefined ? {} : { exitCode: notify.exitCode }),
        ...(notify.signal === undefined ? {} : { signal: notify.signal }),
        ...(notify.durationMs === undefined ? {} : { durationMs: notify.durationMs }),
        ...(notify.command === undefined ? {} : { command: notify.command }),
        ...(notify.tail === undefined ? {} : { tail: notify.tail }),
        ...(notify.truncatedBytes === undefined ? {} : { truncatedBytes: notify.truncatedBytes }),
    };
}

export function jobOwnerOf(chatId: string, botId: string): string {
    return `${chatId}${SEP}${botId}`;
}

/** 归属串 → 房间 / 成员；不是本形态（或被别的宿主起的）返回 undefined */
export function parseJobOwner(owner: string | undefined): JobOwner | undefined {
    if (owner === undefined) return undefined;
    const at = owner.lastIndexOf(SEP);
    if (at <= 0 || at === owner.length - 1) return undefined;
    return { chatId: owner.slice(0, at), botId: owner.slice(at + 1) };
}

export interface ChatJobsHost {
    /** 运行产物根（账本的 `meta.json` / `out.log` 落这里；diy2 = `<home>/log/job/runs`） */
    rootDir: string;
    /**
     * 一条 run 收口之后去哪（房间自己决定是插话还是只留一条 notice）。
     *
     * **返回 false = 没人接**（房间已删 / 成员已退）：账本会把它记成
     * `delivered: false` 并写进 run 目录的 `done.json` —— 否则结局静默消失，
     * 只剩盘上一堆没人认领的产物。
     */
    onDone: (event: JobDoneEvent, owner: JobOwner) => boolean | void | Promise<boolean | void>;
    /**
     * 账本变了（新起一条 / 收口一条）—— 给宿主的「全局活动」推导用。
     * 不传 = 没人关心（agent 自己的 `job` 工具就是工具调用式的，不需要推）。
     */
    onChange?: () => void;
}

/**
 * 进程级账本（一张表一个进程 —— 包不提供单例，谁 new 谁负责）。
 *
 * **必须与 `BotRuntime` 共用同一个实例**：`bash(background:true)` 起的 run 和 `job` 工具
 * 查的是同一张表，否则模型起了活却查不到自己那条。
 */
export function createJobRegistry(host: ChatJobsHost): RunRegistry {
    return new RunRegistry({
        maxRuns: MAX_RUNS,
        rootDir: host.rootDir,
        ...(host.onChange === undefined ? {} : { onChange: host.onChange }),
        notifier: (event) => {
            const owner = parseJobOwner(event.taskUri);
            // 归属串不是本形态（被别的宿主起的）：同样算「没人接」
            if (owner === undefined) return false;
            return host.onDone(event, owner);
        },
    });
}
