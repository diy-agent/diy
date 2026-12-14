// tools/index.ts —— 房间的工具装配。
//
// 分工（2026-11-21 收口，见 docs/plans/2026-11-21-diy1-gap-review.md）：
//   · **语义归内核**：read / write / edit 来自 `@diy-agent/tools::buildTools`，
//     bash / pwsh 来自 `@diy-agent/tools::makeShellTool` —— 续读窗口、原子写、unified diff、
//     字符归一匹配、输出上限、超时杀组、结果头只有一份实现。
//     （以前这里有两份"精简移植"，头注写着"等 build 图修好再换回去"；理由已过期。）
//   · **房间不再加路径规矩**（2026-11-21 用户裁，与 diy1 / 内核同口径）：原先这里有个 `inside`，
//     只拦 read / write / edit 的 `path` —— 但「任务在 git worktree 里」时文件在房间目录之外，
//     write / edit 一律拒、只能退回 `bash` 写 —— 文件改动从此没有 diff 摘要、也没走统一的写路径
//     （diy1 那边还多一层 onAudit 落盘；diy2 本来就没有审计，不拿它当理由），而它本来就不是沙箱
//     （bash 从来不受它约束）。房间目录只是相对路径基准与命令的 cwd。
//   · **宿主能力补在这里**：`ask`（提问闸门）、`journal`（任务日志）、`job`（后台作业账本）。
//     后两者的落点由房间决定（store）；作业表由进程级 RunRegistry 提供。

import type { ToolSet } from 'ai';

import { buildTools, detectPreferredShell, makeShellTool, type ShellSpec } from '@diy-agent/tools';
import { makeJobTool, type RunRegistry } from '@diy-agent/jobs/node';

import type { AskGate } from '@diy-agent/entity-runtime';
import { workArtifactTool } from './artifacts';
import { askTool } from './ask';
import { batchTools } from './batch';
import { compressTool, type CompressHost } from './compress';
import { capEveryTool } from './delivery';
import { journalTool } from './journal';
import { skillTool } from './skills';
import type { SkillLookup } from '@diy-agent/entity-runtime';
import { postMessageTool, type BotPoster } from './post-message';
import { runCodeTool, type RunCodeHost } from './run-code';
import { startWorkflowTool, type StartWorkflowHost } from './start-workflow';
import { unitTools, type UnitHost } from './units';
import { readImageTool, type ReadImageOptions } from './read-image';

export type { AdoptImage, ReadImageOptions } from './read-image';
export type { BotsHost, BotPoster, BotBrief } from './post-message';
export type { UnitHost } from './units';

export type { StartWorkflowHost, StartWorkflowInput, RequirementDraft } from './start-workflow';
export type { RunCodeHost } from './run-code';
export type { CompressHost, CompressOutcome } from './compress';
export { DEFAULT_RUN_CODE_TIMEOUT_MS } from './run-code';

/**
 * 一条 bash 命令的缺省预算（毫秒）。
 *
 * 300_000 抄的是 diy1 `DEFAULT_LIMITS.bashTimeoutMs` —— 这里**必须有缺省**：
 * 「0 = 不设超时」看着更自由，实际是把「一轮挂住」的坑丢给调用方（步数刹车管不到
 * 一条卡死的 `npm test`，只会一直挂到人来看）。要放开就显式传 0。
 */
export const DEFAULT_BASH_TIMEOUT_MS = 300_000;

/** 房间能看见 / 能动的那部分后台作业（可见性判据 = 归属串） */
export interface ChatJobs {
    readonly registry: RunRegistry;
    /** 本成员的归属串（`<roomId>#<botId>`；与 `jobs.ts::jobOwnerOf` 同源） */
    readonly owner: string;
}

export interface ChatToolsOptions {
    /** 房间的工作目录（相对路径的解析基准，也是命令的 cwd；**不是**可写范围） */
    cwd: string;
    /** 是否开放 shell；缺省开放 */
    shell?: boolean;
    /**
     * 技能查找（`skill` 工具）：名字 → SKILL.md 正文 + location。
     * 不传 = 没这个工具（模型只能照着 `vars.skills[].location` 自己 read）。
     */
    skills?: SkillLookup;
    /** bash 的执行预算：单条命令超时（毫秒；0 = 不设超时）。不传 = `DEFAULT_BASH_TIMEOUT_MS`（300s，与 diy1 同值） */
    bashTimeoutMs?: number;
    /** 提问闸门；不传 = 没有 ask 工具 */
    ask?: AskGate;
    /** 提问的归属成员（按成员停止时只取消他家的提问） */
    askOwner?: string;
    /** 任务日志写入口；不传 = 没有 journal 工具 */
    onJournal?: (input: { kind: import('@diy-agent/entity-runtime').JournalKind; text: string }) => void;
    /**
     * 任务的需求账本树（读写）；不传 = 没有 `unit_*` 工具。
     * 非 task 房间不该传：unit 是 task 私有的，没有任务就没有图。
     */
    units?: UnitHost;
    /** 后台作业；不传 = bash 没有 `background`、也没有 `job` 工具 */
    jobs?: ChatJobs;
    /**
     * 工具的「活证据」（`bash` 吐出一块输出就调一次，**已节流**、不带内容）：
     * 进度账本用它把 `alive` 置真 —— 对着 12 分钟的长命令，界面才是「有进展 3s前」
     * 而不是一个 5 分钟不动就进 slow 的死秒（2026-12-13）。
     */
    onToolOutput?: (info: { tool: string; toolCallId?: string }) => void;
    /**
     * 产物清单的显式维护（`work_artifact` 工具：attach / update / drop）；不传 = 没这个工具。
     * 自动捕获在 `db.appendItem` 里，这条是「用户要求改/挂」时的结构化出口。
     */
    artifacts?: { store: import('@diy-agent/entity-runtime').Store; roomId: string };
    /**
     * 起一次工作流（`start_workflow` 工具）；不传 = 没这个工具。
     * 只有任务房会传（工作流房不能起工作流，项目房没有任务归属）。
     */
    startWorkflow?: StartWorkflowHost;
    /**
     * 代码执行（`run_code`）；不传 = 没这个工具。
     * 引擎实现由调用方给（进程内 vm / worker / 子进程），本文件只负责把它包成工具。
     */
    code?: RunCodeHost;
    /**
     * `read_image` 的配置；不传 = 不注册这个工具（没有可用视觉模型）。
     *
     * 模型选择在 room 里完成：全局 `visionModel` 优先，否则当前 image-capable 模型；
     * 两者都没有就不给工具，而不是给一个调用必错的工具。
     */
    readImage?: ReadImageOptions;
    /**
     * 跨 bot 发消息（`post_message`）；不传 = 没这个工具。
     *
     * 为什么由宿主给：一个 bot 只知道自己的会话，不知道「世界上还有哪些 bot」——
     * 那属于实例层（`bots` 表 + 删 bot / 权限）。工具层只负责把意图包成工具。
     */
    postMessage?: BotPoster;
    /**
     * 压缩落盘（`compress` 工具：摘要由模型自己写，这里只执行 + 落结论卡）；不传 = 没这个工具。
     * 由房间按成员绑好（压缩 per bot，宿主知道自己有哪些 session / 怎么 appendItem）。
     */
    compress?: CompressHost;
    /**
     * 投递层截断（只改"发给模型的那一份"，execute 的返回值仍是全文）；可返回 Promise。
     *
     * **不只是 bash 的**（2026-11-27 改）：装配完 ToolSet 后统一遍历注入，见 `./delivery.ts`。
     * 以前只传给了 makeShellTool，read / run_code / job 各自另立预算 —— 那正是「大输出顶爆
     * 这一轮」与「被裁两遍」的同一个根因。
     */
    toModelOutput?: (text: string, toolCallId: string) => string | Promise<string>;
}

/** shell 能力探测只做一次（`DIY_SHELL` 是启动期环境事实，不是每房间一份） */
let shellSpec: ShellSpec | undefined;
function preferredShell(): ShellSpec {
    shellSpec ??= detectPreferredShell();
    return shellSpec;
}

/**
 * 工具输出的「活证据」节流：同一个工具调用 ≥1s 一次。
 *
 * 为什么在边界处就节流：`tail -f` / `yes` 这类每秒几千块的输出，逐块往外转是白烧 CPU，
 * 而界面文案精度只到秒（「有进展 3s前」）。**只转「还在吐」这个事实，不转内容。**
 */
export function throttleToolOutput(
    emit: (info: { tool: string; toolCallId?: string }) => void,
    now: () => number = Date.now,
    windowMs = 1_000,
): (info: { tool: string; toolCallId?: string }) => void {
    const last = new Map<string, number>();
    return (info) => {
        const key = `${info.tool}\u0000${info.toolCallId ?? ''}`;
        const at = now();
        const prev = last.get(key);
        if (prev !== undefined && at - prev < windowMs) return;
        last.set(key, at);
        emit(info);
    };
}

/** 给一个房间装配工具集 */
export function buildRoomTools(options: ChatToolsOptions): ToolSet {
    const { cwd } = options;
    const extra: ToolSet = {};
    const beatTool =
        options.onToolOutput === undefined ? undefined : throttleToolOutput(options.onToolOutput);

    // 跨 bot 发消息：没用宿主就根本没有这个工具（而不是给了再失败）
    if (options.postMessage !== undefined) extra.post_message = postMessageTool(options.postMessage);
    // 压缩：同上，没给宿主就没有这个工具
    const compress = compressTool(options.compress);
    if (compress !== undefined) extra.compress = compress;

    // 技能：按名字取全文（索引里的 location 给了路径，这里再给一个不靠拼路径的入口）
    if (options.skills !== undefined) extra.skill = skillTool(options.skills);

    if (options.shell !== false) {
        const spec = preferredShell();
        const jobs = options.jobs;
        extra[spec.kind === 'pwsh' ? 'pwsh' : 'bash'] = makeShellTool(spec, {
            cwd,
            // 不传 ≠ 不限：缺省就带预算（见 DEFAULT_BASH_TIMEOUT_MS）
            limits: { bashTimeoutMs: options.bashTimeoutMs ?? DEFAULT_BASH_TIMEOUT_MS },
            // 有输出 = 还活着（节流在 `throttleToolOutput`，每次调用各算各的）
            ...(beatTool === undefined
                ? {}
                : {
                      onOutput: (_chunk: Buffer, call: { toolCallId?: string }) =>
                          beatTool({
                              tool: spec.kind === 'pwsh' ? 'pwsh' : 'bash',
                              ...(call.toolCallId === undefined ? {} : { toolCallId: call.toolCallId }),
                          }),
                  }),
            // 投递层截断统一在下面遍历注入（见 ./delivery.ts）—— 这里不再单传，
            // 否则「bash 接了、别人没接」的分叉会再次长出来。
            // 后台模式：**不传就没有 background 参数**（免得告诉模型一个必然失败的选择）
            ...(jobs === undefined
                ? {}
                : {
                      background: async (input: {
                          command: string;
                          timeoutMs: number;
                          toolCallId?: string;
                          cwd?: string;
                      }) => {
                          const run = await jobs.registry.spawn({
                              command: input.command,
                              // 后台命令也认 `cwd`（与前台同一语义；解析与校验已在 shell 工具里做完）
                              cwd: input.cwd ?? cwd,
                              title: input.command.split('\n')[0]?.slice(0, 120) ?? input.command.slice(0, 120),
                              origin: {
                                  taskUri: jobs.owner,
                                  ...(input.toolCallId === undefined ? {} : { toolCallId: input.toolCallId }),
                              },
                              // 只有模型显式写了 timeout 才设截止：后台 daemon 不该被缺省值静默做掉
                              ...(input.timeoutMs > 0 ? { deadlineMs: input.timeoutMs } : {}),
                          });
                          return [
                              `已转到后台：${run.id}（状态 ${run.state}）`,
                              `输出：${run.logPath}`,
                              '结束时会插话通知你，**不要轮询**；查状态 / 取输出 / 停止用 job 工具。',
                          ].join('\n');
                      },
                  }),
        });
        if (jobs !== undefined) {
            extra['job'] = makeJobTool({
                registry: jobs.registry,
                // 越权边界：一条 run 只对它被起出来的那个成员可见（同一进程里别的房间 / 成员看不见）
                visible: (info) => info.origin?.taskUri === jobs.owner,
                scopeLabel: '本 bot',
                // `job wait` 期间日志还在涨 ⇒ 活的证据（与 bash 的 stdout 心跳同一条通道）
                ...(beatTool === undefined
                    ? {}
                    : { onOutput: (info: { toolCallId?: string }) => beatTool({ tool: 'job', ...info }) }),
            });
        }
    }

    const ask = askTool(options.ask, options.askOwner);
    if (ask !== undefined) extra['ask'] = ask;
    if (options.onJournal !== undefined) extra['journal'] = journalTool(options.onJournal);
    if (options.units !== undefined) Object.assign(extra, unitTools(options.units));
    // 批次（当前工作包）：**批级内容的唯一写入口**（2026-12-12）——unit 上不再有 plan / todos，
    // 所以它必须与 `unit_*` 一起装配，缺了它模型就没有地方写「这批怎么做」。
    if (options.units !== undefined) Object.assign(extra, batchTools(options.units));
    // 产物：自动捕获只认「当时有 doing 的需求」，改不了；用户要改链接/归属时得有个出口
    if (options.artifacts !== undefined) extra['work_artifact'] = workArtifactTool(options.artifacts);
    if (options.startWorkflow !== undefined) extra['start_workflow'] = startWorkflowTool(options.startWorkflow);
    if (options.code !== undefined) extra['run_code'] = runCodeTool(options.code);
    // 「自己截图自己看」：不给它这个入口，它会去 bash+curl 拼 raw API（实测过）。
    // 没有可用视觉模型时**不注册**；用户附件在主消息里只有描述 + path。
    if (options.readImage !== undefined) extra['read_image'] = readImageTool(options.readImage);

    const tools = buildTools({ cwd, extraTools: extra });
    // 投递层的唯一接线点：每个工具都挂同一个截断器（未超限时逐字符原样，不碰缓存）
    return options.toModelOutput === undefined ? tools : capEveryTool(tools, options.toModelOutput);
}
