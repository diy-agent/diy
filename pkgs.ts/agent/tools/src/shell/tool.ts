// @diy-agent/tools/src/shell/tool.ts — `bash` / `pwsh` **工具定义**（宿主无关的那一半）
//
// 从 apps/diy-app/src/main/services/local-agent.ts 的 `makeShellTool` 搬来（##515 第 1 步）。
// **工具描述（用户可见文案）逐字照搬** —— 那些是用户踩坑总结出来的（超时 / 转后台 / stdin / 平台语法），
// 不许在搬包时缩写。宿主没提供的能力（如 job 账本）对应那一句才许去掉。
//
// 与宿主的切面只有 `ShellToolHost` 这几个回调：
//   audit（审计写哪）· onSpawn / onControl / onEnd（进程与转后台登记）·
//   toModelOutput（投递层截断）· background（job 账本，不传 = 本宿主不开放 background）·
//   effectiveArgs（与聊天里显示的「工具实际收到」共用同一份）
// 工具语义（前台执行 / 抛错判据 / 结果头）全在这里，宿主改不了。

import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';

import { tool } from 'ai';
import { z } from 'zod';
import { renderFieldDocs } from '@diy-agent/context/schema/schema-doc';
import { foldCdPrefix } from './cd-prefix.js';
import { BASH_RESULT_HEAD_SCHEMA, renderBashHead, slimBashHead } from './result.js';
import { runBash, type BashControl, type ShellLimits, type ShellRuntime } from './run.js';
import type { ShellSpec } from './spec.js';

/** 一次 shell 工具的审计事件（宿主决定写去哪、补什么身份：taskUri / 会话目录） */
export interface ShellAuditEvent {
    readonly phase: 'bash-start' | 'bash-end';
    readonly cwd: string;
    readonly command: string;
    /** 结果摘要（bash-end 用；已截断） */
    readonly result?: string;
    /** 耗时 ms（bash-end 用） */
    readonly ms?: number;
}

/** 一次工具调用的身份（宿主登记 / 摘登记时对号用） */
export interface ShellCallInfo {
    readonly command: string;
    /** SDK 给的 toolCallId（没有它就没法把 UI 按钮和调用对上） */
    readonly toolCallId?: string;
}

/** 「生效参数」：缺省值补完之后的实参（与聊天里显示的那份必须同源） */
export interface ShellEffectiveArgs {
    readonly command: string;
    readonly timeout: number;
    readonly background: boolean;
    /** 这条命令实际在哪个目录跑（`cwd` 参数解析后的绝对路径；必填，没有「省略」这一档） */
    readonly cwd?: string;
}

/**
 * 宿主切面。**全部可选** —— 一个都没有也能跑（纯前台执行 + 包内兜底），
 * diy-app 把审计 / job 账本 / 进程名册 / 投递截断都接在这上面。
 */
export interface ShellToolHost {
    /** 工作目录（相对路径的解析基准，也是命令的 cwd） */
    readonly cwd: string;
    /** 执行预算（只认 bashTimeoutMs） */
    readonly limits: ShellLimits;
    /** 平台能力（detached / 杀整组）；不传 = 包内兜底 */
    readonly runtime?: ShellRuntime;
    /** 执行审计（write-ahead：bash-start 先落盘再执行，保证最后一幕不丢） */
    readonly audit?: (event: ShellAuditEvent) => void;
    /**
     * **执行前的拦截钩子**（可选）。宿主决定「这条命令会不会把宿主自己干掉」。
     *
     * 为什么在宿主而不是本包：判据依赖「谁是宿主」—— 那只有宿主自己知道
     * （diy 的判据是 `DIY_HOME`：生产实例是 `~/.diy`，agent 自建的在 build 下的变体 home）。
     * 本包是公共能力，不认识任何具体的数据根。
     *
     * 返回 `{ block: true, reason }` ⇒ **不执行**，把 reason 当工具结果返回。
     * 为什么是"返回结果"而不是抛异常：模型看到「为什么被拦」才有机会换个做法；
     * 抛异常在工具层会被记成失败，模型容易理解为「命令执行出错」而不是「这条不许跑」。
     */
    readonly beforeRun?: (command: string) => { readonly block: true; readonly reason: string } | undefined;
    /**
     * 「生效参数」补缺省。diy-app 传 `shared/tool-args::effectiveBashArgs`——
     * 聊天里显示「工具实际收到」用的是**同一份**，两处各补一次必然漂成"界面说前台、实际跑后台"。
     */
    readonly effectiveArgs?: (raw: {
        command: string;
        timeout?: number;
        background?: boolean;
        cwd?: string;
    }) => ShellEffectiveArgs;
    /** 子进程起来了（宿主登记进程组归属 / 面板 pid） */
    readonly onSpawn?: (pid: number, call: ShellCallInfo) => void;
    /**
     * 收到一块输出（只报「还在吐」这个事实，**不交内容**）。
     *
     * 用途是进度心跳：一个跑 5 分钟一直在吐字的命令，界面上不该是一个死秒
     * （2026-12-13「有进展 3s前」）。节流归调用方 —— 这里不假定频率。
     */
    readonly onOutput?: (chunk: Buffer, call: ShellCallInfo) => void;
    /** 前台调用的「转后台」句柄（宿主登记到自己的表；不登记 = UI 没有按钮） */
    readonly onControl?: (ctl: BashControl, call: ShellCallInfo) => void;
    /** 前台执行结束（正常 / 异常都调；宿主摘登记、释放进程组名册） */
    readonly onEnd?: (info: ShellCallInfo & { pid?: number }) => void;
    /**
     * 投递层截断（##127）：不传 = 原样。可返回 Promise（原文落盘是 IO）。
     */
    readonly toModelOutput?: (text: string, toolCallId: string) => string | Promise<string>;
    /**
     * 后台模式（##408 刀 8）：**不传 = 本宿主没有 job 账本 ⇒ 不开放 `background`**
     * （参数与描述里那一句一起消失，免得告诉模型一个必然失败的选择）。
     *
     * 2026-12-08：多了 `cwd`（与前台同一个语义）—— 后台命令也要能指定在哪个目录跑，
     * 否则「起服务」这类命令依旧得写 `cd xx && …`。
     */
    readonly background?: (input: {
        command: string;
        timeoutMs: number;
        toolCallId?: string;
        cwd?: string;
    }) => Promise<string>;
}

/**
 * 把 `cwd` 参数解成绝对路径。相对路径按房间目录（`base`）解析，`~/x` 展开 home。
 *
 * 2026-12-12 用户裁：「cwd 应该设为必须变量」—— 参数存在不等于会被用（实测 12 月 12368 次
 * bash 调用里只有 723 次给了 cwd，79% 的命令还在写 `cd xx && …`），于是去掉「省略 = 房间目录」这一档：
 * 工作目录必须每次写明，模型不能靠缺省撞对。
 *
 * 为什么不在命令里让模型自己 `cd`（2026-12-08 用户口径：「目录更像是一种备注……执行 bash 时
 * 设置 cwd，就不需要 `cd xx`」）：`cd … && …` 每多一层就多一次拼错的机会，而且失败时到底是
 * 「目录不对」还是「命令不对」看不出。把它提成参数：解析一次、结果头里也带它。
 */
export function resolveCommandCwd(input: string, base: string): string {
    const text = input.trim();
    const expanded = text === '~' ? homedir() : text.startsWith('~/') ? resolve(homedir(), text.slice(2)) : text;
    return resolve(base, expanded);
}

/** 工作目录能不能用：不能用就返回一句人话（`undefined` = 可用） */
function dirProblemOf(dir: string): string | undefined {
    try {
        return statSync(dir).isDirectory() ? undefined : '是个文件，不是目录';
    } catch {
        return '目录不存在';
    }
}

/** 审计里的结果摘要上限（与宿主 appendAudit 的口径一致） */
function clip(s: string, n: number): string {
    return s.length <= n ? s : `${s.slice(0, n)}\n…（已截断 ${s.length - n} 字符）`;
}

/**
 * 包内缺省「生效参数」（宿主不传 effectiveArgs 时用）。
 *
 * 口径与 diy-app 的 `shared/tool-args::effectiveBashArgs` 一致（##454）：
 * `timeout` 省略 / 0 = 不设超时；负数 / 小数夹到 0 / 向下取整；非数字当没给；`background` 只认严格 true。
 * ⚠️ 宿主要有自己的「同一份」实现（聊天显示要用）就传 `effectiveArgs` —— 别让两处各补一次。
 */
function defaultEffectiveArgs(raw: {
    command: string;
    timeout?: number;
    background?: boolean;
    cwd?: string;
}): ShellEffectiveArgs {
    const t =
        typeof raw.timeout === 'number' && Number.isFinite(raw.timeout) ? Math.max(0, Math.floor(raw.timeout)) : 0;
    return {
        command: raw.command,
        timeout: t,
        background: raw.background === true,
        ...(raw.cwd === undefined ? {} : { cwd: raw.cwd }),
    };
}

/**
 * 头字段说明后面那句「你看到的那份更短」：`slimBashHead` 只作用于投递层，
 * 说明书里 `renderFieldDocs` 列的是**完整头**的全部字段 ——
 * 不点明这层差，等于告诉模型几个它永远收不到的键（2026-12-12 review 抓到）。
 */
const SLIM_HEAD_NOTE =
    '（注意：**发给你的这一份头更短** —— `duration_ms` / `timeout_ms` / `stdout_bytes` / `stderr_bytes` 已省略，' +
    '`timed_out: false` / `killed: false` 也不出现，缺席即正常；这些事实在界面卡片上。判断怎么结束的看 `ok` / `exit_code` / `timed_out` / `killed` / `truncated`。）';

/**
 * 造一个 shell 工具（`bash` 或 `pwsh`，由 `spec.kind` 定）。
 *
 * 一个 spec = 一个工具：Windows 上 bash（Git Bash）与 pwsh 可能并存，两个都装、各自一套文案。
 */
export function makeShellTool(spec: ShellSpec, host: ShellToolHost) {
    const isBash = spec.kind === 'bash';
    const cwd = host.cwd;
    const supportsBackground = host.background !== undefined;
    return tool({
        description: (isBash
            ? [
                  '**何时用**：要跑命令（构建 / 测试 / git / 搜索 rg / 起服务）时用。',
                  '在项目目录执行 bash 命令并返回输出（查文件、跑命令、看系统信息）。',
                  '**缺省不设超时**（命令跑多久工具就等多久）；要限时就显式给 `timeout`（毫秒，到点整组 SIGKILL，并照样返回已收到的输出）。超时 / 取消 / 输出溢出都会杀掉整个进程组，且**照样返回结果**（不抛错）—— 看头里 timed_out / killed 判断怎么结束的。',
                  '命令退出后若有子孙进程还握着输出管道，最多再等 200ms 就返回（拿到已收到的输出），不会因为 `nohup … &` 这类后台孙进程挂死。',
                  ...(supportsBackground
                      ? [
                            '`background: true` 把长任务转到后台并**立即返回**作业 id —— 结束时会插话通知你，**不要轮询**（sleep 再查属于轮询），期间可以放心结束本轮去做别的事。查状态 / 取输出 / 停止用 `job` 工具。',
                            '后台起的是**服务**（lab / dev server）时，本轮回复必须给全：地址（带端口、能点）+ 用途 + 怎么停 —— 只说「已启动」等于没说（人还得回来问「链接呢」）。',
                        ]
                      : []),
                  // 与其它工具的分工（2026-12-12 u10）：bash 最容易变成「什么都在里面干」的万能工具
                  '**分工**：看文件内容用 `read`（带行号、可 offset 续读）、改几行用 `edit`、新建整份用 `write`、调 API / 批处理用 `run_code`；本工具留给「跑命令」本身（构建 / 测试 / git / 搜索 `rg` / 起服务）。',
                  '长任务写法：`nohup <命令> > /tmp/x.log 2>&1 < /dev/null & disown` 立刻返回，然后用**另一条**命令 `tail /tmp/x.log` 取增量；不要在同一条命令里 sleep 等它跑完。',
                  'stdin 已接 /dev/null：`cat`、无参 `grep` / `rg` 立刻拿到 EOF，不会挂住等输入。',
                  '`cwd` = **这条命令真正要跑的目录**（不一定是房间目录）：绝对路径，或相对房间目录的相对路径（`~/x` 会展开）；房间目录见上下文里的 `cwd`。**每一条命令都写它**。**换目录就换 `cwd`，不要写 `cd xx && …`**（写了的话工具会把那个目录折进 `cwd` 再跑，但那是兜底，不是写法）；结果头里带的就是实际跑的那个目录 —— 它和参数不一样，就说明你写错了。',
                  '**每次调用先写 `description`（一句话说清这条命令在干什么），再写 `command`** —— 它和 `cwd` 一样是**必填**，漏了这条调用会被入参校验直接拒掉：命令不会执行、这一步等于白跑（卡片上也只剩命令原文，人看不出意图）。',
                  '**调用范例**（本目录 / 换目录两种）：',
                  '· `{"description": "列仓库里的 TODO", "command": "rg -n TODO pkgs.ts", "cwd": "<本房间目录>"}`',
                  '· `{"description": "跑工具包单测", "command": "npx vitest run", "cwd": "/abs/path/pkgs.ts/agent/tools"}` —— 换目录就换 `cwd`，**不写** `cd /abs/… && npx vitest run`。',
                  '结果 = YAML 头 + 正文原文（正文逐字不动）。头的字段：',
                  ...renderFieldDocs(BASH_RESULT_HEAD_SCHEMA, '#   '),
                  SLIM_HEAD_NOTE,
              ]
            : [
                  '**何时用**：要跑命令（构建 / 测试 / git / 搜索 / 起服务）时用。',
                  '在项目目录执行 **PowerShell** 命令并返回输出（查文件、跑命令、看系统信息）。', // os-boundary-ok: 用户可见文案
                  // os-boundary-ok: 用户可见文案（语法边界）
                  '语法是 PowerShell，不是 bash：没有 `ls -la` / `grep` / `&&` 这套；文件用 `Get-ChildItem` / `Select-String` / `Get-Content`。Windows PowerShell 5.1 不支持 `&&` / `??`，需要串行就写两条命令或用 `;`。',
                  '**缺省不设超时**；要限时就显式给 `timeout`（毫秒，到点杀整棵进程树，并照样返回已收到的输出）。超时 / 取消 / 输出溢出都会杀掉整棵树，且**照样返回结果**（不抛错）。',
                  ...(supportsBackground
                      ? [
                            '`background: true` 把长任务转到后台并**立即返回**作业 id —— 结束时会插话通知你，**不要轮询**；查状态 / 取输出 / 停止用 `job` 工具。长任务用 `Start-Process` 或 `background: true`，不要在同一条命令里 `Start-Sleep` 等它。',
                        ]
                      : ['长任务用 `Start-Process` 起，不要在同一条命令里 `Start-Sleep` 等它。']),
                  '相对路径按 cwd（**必填**：绝对路径，或相对本房间目录的相对路径）解析；结果 = YAML 头 + 正文原文（正文逐字不动）。头的字段：',
                  '**每次调用先写 `description`（一句话说清这条命令在干什么），再写 `command`** —— 它和 `cwd` 一样是**必填**，漏了会被入参校验直接拒掉：命令不执行、这一步白跑。',
                  '**调用范例**：`{"description": "列出所有 TS 文件", "command": "Get-ChildItem -Recurse *.ts", "cwd": "<本房间目录>"}` —— 三个必填都写上。',
                  '**分工**：看文件用 `read`、改几行用 `edit`、新建用 `write`；本工具留给「跑命令」本身。',
                  'stdin 已接 /dev/null：`Read-Host` / 无参命令会立刻拿到 EOF，不会挂住等输入。',
                  '后台（`background: true`）起的是服务时：本轮回复必须给全地址（带端口）+ 用途 + 怎么停 —— 只说「已启动」等于没说。',
                  ...renderFieldDocs(BASH_RESULT_HEAD_SCHEMA, '#   '),
                  SLIM_HEAD_NOTE,
              ]
        ).join('\n'),
        inputSchema: z.object({
            // 2026-12-12 用户（对齐 dsh 的 bash 工具）：模型先用一句话说清「这条命令在干什么」，
            // 卡片拿它当标题 —— 长命令 / 管道一串，人看不懂。放第一个：模型按参数顺序吐，先写意图。
            // 参数说明学 dsh 的写法（2026-12-13 用户：「说明强度还不够，很少见到 dsh 报错」）：
            // **短、把 required 写在第一个词、给三个「命令 → 意图」例子**。长的解释留在工具级
            // description（那里不挤占参数本身的注意力），参数里只留“必填 + 漏了会怎样 + 例子”。
            description: z
                .string()
                .min(1)
                .describe(
                    '**必填**：一句话说清这条命令在干什么（主动语态，5~10 个词，会当作卡片标题）。' +
                        '漏了这次调用会被直接拒掉（命令不执行）。' +
                        '例：`ls` → 「列当前目录」；`git status` → 「看工作区状态」；`npm install` → 「装依赖」。',
                ),
            command: z.string().describe(isBash ? '要执行的 bash 命令' : '要执行的 PowerShell 命令'), // os-boundary-ok: 用户可见文案
            cwd: z
                .string()
                .min(1)
                .describe(
                    '**必填**：这条命令真正要跑的目录（绝对路径，或相对房间目录；`~/x` 会展开，房间目录见上下文 `cwd`）。' +
                        '**换目录就写这里，不要写 `cd xx && …`**；目录不存在会当场报错。',
                ),
            timeout: z
                .number()
                .optional()
                .describe('本次执行的超时（毫秒）；0 = 不设超时；省略 = 不设超时（##454：默认不超时，显式设置就尊重）'),
            ...(supportsBackground
                ? {
                      background: z
                          .boolean()
                          .optional()
                          .describe(
                              '后台执行：立即返回作业 id，输出落日志文件；结束时会插话通知你。不需要在命令末尾加 &。' +
                                  '查状态/输出/停止用 job 工具。**后台同样缺省不设超时**；' +
                                  '要限时就显式给 timeout，到点整组停止。',
                          ),
                  }
                : {}),
        }),
        // ##127：单条工具输出的截断**只落投递层** —— `toModelOutput` 改写「发给模型的那一份」
        // （超 2000 行 / 64KB 时头尾 + marker + 原文落盘可 read 回取），`execute` 的返回值
        // 仍是全文（落进 ops 的原文永不动）。截断实现归宿主（见 services/tool-output.ts）。
        toModelOutput: async ({ toolCallId, output }) => {
            const text = String(output);
            // 顺序要紧：**先交宿主截断，再瘦身**。
            // 反过来（先瘦身）会让宿主落盘的「原文」变成被删过字段的那一份 ——
            // `capToolOutput` 存下的就是它收到的 `text`，`read` 回取原始输出的人会少 4 个字段。
            // 两件事都只改「发给模型的那一份」：`execute` 的返回值、落 ops 的原文仍是完整头
            // （界面卡片靠它画耗时 / 字节数）。
            const value = host.toModelOutput === undefined ? text : await host.toModelOutput(text, toolCallId);
            return { type: 'text' as const, value: slimBashHead(value) };
        },
        execute: async ({ command, timeout, background, cwd: rawCwd }, opts) => {
            const execOpts = opts as { abortSignal?: AbortSignal; toolCallId?: string } | undefined;
            const call: ShellCallInfo = {
                command,
                ...(execOpts?.toolCallId ? { toolCallId: execOpts.toolCallId } : {}),
            };
            const t0 = Date.now();
            /*
             * 工作目录：`cwd` 参数（2026-12-08 用户口径「执行 bash 时设置 cwd，就不需要 cd xx」；
             * 2026-12-12 又收一道：**必填**，不再有「省略 = 房间目录」—— 那条缺省正是 79% 的
             * 命令还在写 `cd xx && …` 的原因）。
             *
             * 解析规则：绝对路径照用，相对路径按房间目录解析，`~/x` 展开 home。
             * 缺 / 空串 ⇒ 不执行、不回退，直接告诉模型该写什么。
             * 不存在 / 不是目录时**当场说清**（带上按什么解析出来的绝对路径）——
             * 让 spawn 去报 `ENOENT` 的话，模型分不清是「目录不对」还是「命令不对」。
             */
            const requested = typeof rawCwd === 'string' ? rawCwd.trim() : '';
            if (requested === '') {
                return (
                    renderBashHead({
                        ok: false,
                        duration_ms: 0,
                        timeout_ms: 0,
                        timed_out: false,
                        killed: false,
                        truncated: false,
                        stdout_bytes: 0,
                        stderr_bytes: 0,
                        cwd,
                    }) +
                    `[工作目录必填] 这次调用没给 \`cwd\`，命令未执行（本房间目录 = ${cwd}）。\n` +
                    `每条命令都要写明 cwd：本目录就给 \`${cwd}\`，别的目录给绝对路径或 \`~/…\`。`
                );
            }
            const requestedDir = resolveCommandCwd(requested, cwd);
            /*
             * 命令里又写了 `cd X && rest`（2026-12-12 用户实测：「cwd 一样没人用，你看你自己都不用，
             * 宁可 cd …」—— 当天我自己 25 步里写了 8 次）—— 把 X 折进目录、命令只留 rest：
             * 语义完全等价（`cd X && rest` 在 shell 里就是「在 X 里跑 rest」），但结果头里的 cwd
             * 从此是真的、卡片也照着它画。折不了（含 $ / 通配等）就原样跑，宁可不管也不冒险。
             */
            const folded = foldCdPrefix(command);
            const execCommand = folded.command;
            const dir = folded.cwd === undefined ? requestedDir : resolveCommandCwd(folded.cwd, requestedDir);
            {
                const problem = dirProblemOf(dir);
                if (problem !== undefined) {
                    return (
                        renderBashHead({
                            ok: false,
                            duration_ms: 0,
                            timeout_ms: 0,
                            timed_out: false,
                            killed: false,
                            truncated: false,
                            stdout_bytes: 0,
                            stderr_bytes: 0,
                            cwd: dir,
                        }) +
                        `[工作目录不可用] ${dir}：${problem}。\n` +
                        `（这条 cwd 按房间目录 ${cwd} 解析；要给绝对路径或用 ~/…）`
                    );
                }
            }
            // 自杀护栏（2026-11-05 恢复，判据改由宿主注入）：
            // 以前写死在这里的判据是「命令文本 + main/index.mjs」，分不清宿主与 agent 自建实例。
            // 现在只留**钩子位**，判据归宿主（它知道自己的数据根）——
            // 本包是公共能力，不该认识 `DIY_HOME` 这种东西。
            const verdict = host.beforeRun?.(execCommand);
            if (verdict?.block === true) {
                return (
                    renderBashHead({
                        ok: false,
                        duration_ms: 0,
                        timeout_ms: 0,
                        timed_out: false,
                        killed: false,
                        truncated: false,
                        stdout_bytes: 0,
                        stderr_bytes: 0,
                        cwd: dir,
                    }) + `[已拦截] ${verdict.reason}`
                );
            }
            // write-ahead 审计：先落盘再执行，保证最后一幕不丢
            host.audit?.({ phase: 'bash-start', cwd: dir, command: execCommand });
            // **生效参数**：缺省值只在这里补一次（宿主传 effectiveArgs 时与聊天显示同源）。
            const eff = (host.effectiveArgs ?? defaultEffectiveArgs)({
                command: execCommand,
                ...(typeof timeout === 'number' ? { timeout } : {}),
                ...(typeof background === 'boolean' ? { background } : {}),
                cwd: dir,
            });
            // ── 后台模式（##408 刀 8）──
            // 与前台共用**同一个** bash 工具和同一套入参，只由 `background` 一位分叉：
            //   · 前台 = 阻塞到结束（缺省不设超时，显式 timeout 才限时）——「现在就要结果」
            //   · 后台 = 立即返回 id + 日志路径，结束时插话唤醒——「等得起，先干别的」
            // 这也是 opencode `shell` 工具的形状（`background` + `timeout` 两位），
            // 两边的口径一致，模型不必学两套。
            // ⚠️ 后台那一路**整段归宿主**（run 账本 / 审计 / 通知都在宿主），本层只转交一次。
            if (eff.background) {
                if (!host.background) {
                    throw new Error('[后台不可用] 本宿主没有作业账本（background 仅 diy-app 开放）');
                }
                return host.background({
                    command: execCommand,
                    timeoutMs: eff.timeout,
                    cwd: dir,
                    ...(call.toolCallId ? { toolCallId: call.toolCallId } : {}),
                });
            }
            // ── 前台命令**不登记**（##408 刀 16，用户 2026-10-24 定口径）──
            // 「前台进程不进观察名单，不属于 job，就是当前 llm 自己的事，不管、不列出、
            // 不记录。job 现阶段只管后台任务。」
            // 于是：不建 run 行、不落 out.log、不写 meta、不投通知 —— 结果直接回给工具调用方。
            // 唯一保留的是**组号归属**（宿主的 onSpawn）：它不是 job，是"进程总管"认领孤儿的
            // 依据（命令里自己 `nohup xxx &` 的进程，ppid 会变成 launchd，只有组号还记得是谁起的）。
            let fgPid: number | undefined;
            let run: Awaited<ReturnType<typeof runBash>>;
            try {
                run = await runBash(
                    execCommand,
                    dir,
                    host.limits,
                    spec,
                    execOpts?.abortSignal,
                    {
                        onSpawn: (pid) => {
                            fgPid = pid;
                            host.onSpawn?.(pid, call);
                        },
                        ...(host.onControl ? { onControl: (ctl: BashControl) => host.onControl?.(ctl, call) } : {}),
                        // 每吐一块调一次：宿主拿它做心血心跳 + 实时正文流（u10）
                        ...(host.onOutput === undefined
                            ? {}
                            : { onChunk: (chunk: Buffer) => host.onOutput?.(chunk, call) }),
                    },
                    eff.timeout,
                    ...(host.runtime ? [host.runtime] : []),
                );
            } finally {
                // 正常结束（含异常）就把登记摘掉：结束的进程没有「转」这回事，
                // 留在表里只会让 UI 显示一个按了必失败的按钮。
                // 转成功的条目已由宿主的 `detach` 摘除，这里是无操作。
                host.onEnd?.({ ...(fgPid !== undefined ? { pid: fgPid } : {}), ...call });
            }
            host.audit?.({
                phase: 'bash-end',
                cwd: dir,
                command: execCommand,
                ms: Date.now() - t0,
                result: clip(run.text, 500),
            });
            // **抛，不 return**（##353，与 read 的 ##329 同口径）：catch-and-return 的字符串是
            // **正常工具结果** → SDK 走 tool-result 分支 → patch status:"done" → UI 画 ✓（就是
            // 「✓ + Command failed」那种自相矛盾）；抛出 → SDK 发 tool-error → status:"error"
            // → ✗ 且恒展开。失败文案随 error.message 落进 ops —— 模型侧照旧看得到（它要靠
            // 退出码/诊断改命令）。判据（① 非零退出 + 有错误输出 · ③ spawn/IO 失败）全在 runBash 头注。
            if (run.failed) throw new Error(run.text);
            return run.text;
        },
    });
}
