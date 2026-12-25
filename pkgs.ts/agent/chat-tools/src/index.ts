// tools/index.ts —— 房间的工具装配。
//
// 分工（2026-11-21 收口，见 ~/.diy/docs-archive/plans/2026-11-21-diy1-gap-review.md）：
//   · **语义归内核**：read / write / edit 来自 `@diy-agent/tools::buildTools`，
//     bash / pwsh 来自 `@diy-agent/tools::makeShellTool` —— 续读窗口、原子写、unified diff、
//     字符归一匹配、输出上限、超时杀组、结果头只有一份实现。
//     （以前这里有两份"精简移植"，头注写着"等 build 图修好再换回去"；理由已过期。）
//   · **房间不再加路径规矩**（2026-11-21 用户裁，与 diy1 / 内核同口径）：原先这里有个 `inside`，
//     只拦 read / write / edit 的 `path` —— 但「任务在 git worktree 里」时文件在房间目录之外，
//     write / edit 一律拒、只能退回 `bash` 写 —— 文件改动从此没有 diff 摘要、也没走统一的写路径
//     （diy1 那边还多一层 onAudit 落盘；diy2 本来就没有审计，不拿它当理由），而它本来就不是沙箱
//     （bash 从来不受它约束）。房间目录只是相对路径基准与命令的 cwd。
//   · **宿主能力补在这里**：`ask`（提问闸门）、`job`（后台作业账本）。
//     作业表由进程级 RunRegistry 提供。
//   · **域工具不在这里**（2026-12-20 审计 ②）：`journal` / `requirement_*` / `batch` /
//     `work_artifact` 搬去 `@diy-agent/work-tools`；本包只依赖中立的 `agent-tools-contracts`。
//   · **子路径出口**：每个工具都有自己的 exports（`./ask` `/run-code` `/read-image` …），
//     消费者只拿一个工具时不会拉起整棵依赖（`@diy-agent/jobs` 的 `.`/`./node` 同样做法）。

import type { ToolSet } from 'ai';

import { buildTools, detectPreferredShell, makeShellTool, type ShellSpec } from '@diy-agent/tools';
import { makeJobTool } from '@diy-agent/jobs/node';

import { askCancelTool, askStopWhen, askTool, ASK_CANCEL_TOOL } from './ask';
import { compressTool } from './compress';
import { capEveryTool } from './delivery';
import { skillTool } from './skills';
import { mountTools } from './mounts';
import { postMessageTool } from './post-message';
// 2026-12-25 用户裁：Loop 停用（控制 API 先注释掉）。恢复时把下面这行 + chatToolsStopWhen / buildChatTools 里
// 的 loop_report 装配一起解回。
// import { loopReportTool, loopReportStopWhen, LOOP_REPORT_TOOL } from './loop-report';
import type { RunStopWhen } from '@diy-agent/agent';
import { runCodeTool } from './run-code';
import { readImageTool } from './read-image';

// 宿主契约全在中立契约包（`@diy-agent/agent-tools-contracts`，纯类型）：这里只 re-export，
// 装配方（apps/diy2）不必为了一个类型多 import 一个包。域端口（RequirementHost 等）不在本包。
import type {
    AdoptImage,
    AskGate,
    AskInput,
    AskQuestionInput,
    BotBrief,
    BotPoster,
    ChatJobs,
    ChatToolsOptions,
    CompressHost,
    CompressOutcome,
    LoopReportHost,
    LoopReportInput,
    LoopReportOutcome,
    MountHost,
    ReadImageOptions,
    RunCodeHost,
    SkillHit,
    SkillLookup,
    VisionReadInput,
    VisionReadResult,
} from '@diy-agent/agent-tools-contracts';

export type {
    AdoptImage,
    AskGate,
    AskInput,
    AskQuestionInput,
    BotBrief,
    BotPoster,
    ChatJobs,
    ChatToolsOptions,
    CompressHost,
    CompressOutcome,
    LoopReportHost,
    LoopReportInput,
    LoopReportOutcome,
    MountHost,
    ReadImageOptions,
    RunCodeHost,
    SkillHit,
    SkillLookup,
    VisionReadInput,
    VisionReadResult,
};
export { DEFAULT_RUN_CODE_TIMEOUT_MS } from './run-code';
export { LOOP_REPORT_TOOL, loopReportStopWhen, loopReportTool } from './loop-report';
export { ASK_CANCEL_TOOL, ASK_TOOL, askCancelTool, askStopWhen } from './ask';

/**
 * 房间工具循环的完整停止条件：`ask` 发出提问（停下等回答）/ `loop_report` 受理（单 Agent loop
 * 一轮报完）。宿主把它装到 `RunOptions.stopWhen`。
 *
 * （`step_next` 已于 2026-12-19 退役：模型自己排下一轮统一走 `loop_report` + 循环策略。）
 */
export const chatToolsStopWhen: RunStopWhen = async (context) =>
    // 2026-12-25 loop 停用：loopReportStopWhen 注释掉（loop_report 工具已不注册）
    // (await askStopWhen(context)) || loopReportStopWhen(context);
    askStopWhen(context);

/**
 * 一条 bash 命令的缺省预算（毫秒）。
 *
 * 300_000 抄的是 diy1 `DEFAULT_LIMITS.bashTimeoutMs` —— 这里**必须有缺省**：
 * 「0 = 不设超时」看着更自由，实际是把「一轮挂住」的坑丢给调用方（步数刹车管不到
 * 一条卡死的 `npm test`，只会一直挂到人来看）。要放开就显式传 0。
 */
export const DEFAULT_BASH_TIMEOUT_MS = 300_000;

/** 房间能看见 / 能动的那部分后台作业（可见性判据 = 归属串） */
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

/**
 * 把 shell 的输出块变成「实时正文流」（u10）：按调用累积 + UTF-8 流式解码 + 窗口合并。
 *
 * 为什么在这里做而不是在 UI：`tail -f` / 编译进度能每秒吐上千块 —— 每块都发一个事件
 * 等于把事件流灌满。这里 ~150ms 合并一次（首块立刻发），既够「实时」又不刷屏。
 * 解码用 `TextDecoder(..., { stream: true })`：多字节字符被块边界切开时由它补齐。
 * `end()` 由 shell 的 onEnd 调：收尾 flush 并释放该调用的解码器状态（不泄漏）。
 */
export function createToolChunkStreamer(
    emit: (info: { tool: string; toolCallId?: string; chunk: string }) => void,
    options: {
        now?: () => number;
        windowMs?: number;
        /** 安排一次延迟 flush（返回取消函数）；测试可注入假实现 */
        schedule?: (fn: () => void, ms: number) => () => void;
    } = {},
): {
    push(info: { tool: string; toolCallId?: string; bytes: Buffer }): void;
    end(info: { tool: string; toolCallId?: string }): void;
} {
    const now = options.now ?? Date.now;
    const windowMs = options.windowMs ?? 150;
    const schedule =
        options.schedule ??
        ((fn: () => void, ms: number): (() => void) => {
            const timer = setTimeout(fn, ms);
            (timer as { unref?: () => void }).unref?.();
            return () => clearTimeout(timer);
        });
    interface State {
        tool: string;
        toolCallId?: string;
        decoder: TextDecoder;
        text: string;
        /** 上一次 flush 的时刻（undefined = 还没发过，首块立刻发） */
        last?: number;
        cancel?: () => void;
    }
    const states = new Map<string, State>();
    const keyOf = (info: { tool: string; toolCallId?: string }): string => `${info.tool}\u0000${info.toolCallId ?? ''}`;
    const flush = (key: string): void => {
        const st = states.get(key);
        if (st === undefined) return;
        if (st.cancel !== undefined) {
            st.cancel();
            st.cancel = undefined;
        }
        if (st.text === '') return;
        const chunk = st.text;
        st.text = '';
        st.last = now();
        emit({ tool: st.tool, ...(st.toolCallId === undefined ? {} : { toolCallId: st.toolCallId }), chunk });
    };
    return {
        push({ tool, toolCallId, bytes }) {
            const key = keyOf({ tool, ...(toolCallId === undefined ? {} : { toolCallId }) });
            let st = states.get(key);
            if (st === undefined) {
                st = {
                    tool,
                    ...(toolCallId === undefined ? {} : { toolCallId }),
                    decoder: new TextDecoder('utf-8'),
                    text: '',
                };
                states.set(key, st);
            }
            const text = st.decoder.decode(bytes, { stream: true });
            if (text !== '') st.text += text;
            if (st.text === '') return;
            const at = now();
            if (st.last === undefined || at - st.last >= windowMs) {
                flush(key);
                return;
            }
            if (st.cancel === undefined) {
                st.cancel = schedule(
                    () => {
                        const current = states.get(key);
                        if (current !== undefined) current.cancel = undefined;
                        flush(key);
                    },
                    Math.max(0, windowMs - (at - st.last)),
                );
            }
        },
        end({ tool, toolCallId }) {
            const key = keyOf({ tool, ...(toolCallId === undefined ? {} : { toolCallId }) });
            const st = states.get(key);
            if (st === undefined) return;
            const tail = st.decoder.decode();
            if (tail !== '') st.text += tail;
            flush(key);
            states.delete(key);
        },
    };
}

/** 给一个房间装配工具集 */
export function buildChatTools(options: ChatToolsOptions): ToolSet {
    const { cwd } = options;
    const extra: ToolSet = {};
    const beatTool = options.onToolOutput === undefined ? undefined : throttleToolOutput(options.onToolOutput);

    // 跨 bot 发消息：没用宿主就根本没有这个工具（而不是给了再失败）
    if (options.postMessage !== undefined) extra.post_message = postMessageTool(options.postMessage);
    // 压缩：同上，没给宿主就没有这个工具
    const compress = compressTool(options.compress);
    if (compress !== undefined) extra.compress = compress;
    // 2026-12-25 loop 停用：loop_report 工具不再注册（控制 API 先注释掉；恢复时解回）
    // 单 Agent loop 的结果出口（常驻工具表，不随模式增删；能不能调看 vars.loop.enabled 开关）
    // if (options.loopReport !== undefined) extra[LOOP_REPORT_TOOL] = loopReportTool(options.loopReport);

    // 技能：按名字取全文（索引里的 location 给了路径，这里再给一个不靠拼路径的入口）
    if (options.skills !== undefined) extra.skill = skillTool(options.skills);
    // 可挂载上下文资源（u17）：bot 自己看可挂什么、挂上/卸下（`vars.mounts` 动态单元）
    if (options.mounts !== undefined) Object.assign(extra, mountTools(options.mounts));

    if (options.shell !== false) {
        const spec = preferredShell();
        const jobs = options.jobs;
        const shellName = spec.kind === 'pwsh' ? 'pwsh' : 'bash';
        const chunkStream =
            options.onToolOutputChunk === undefined ? undefined : createToolChunkStreamer(options.onToolOutputChunk);
        const beatInfo = (call: { toolCallId?: string }): { tool: string; toolCallId?: string } => ({
            tool: shellName,
            ...(call.toolCallId === undefined ? {} : { toolCallId: call.toolCallId }),
        });
        extra[shellName] = makeShellTool(spec, {
            cwd,
            // 不传 ≠ 不限：缺省就带预算（见 DEFAULT_BASH_TIMEOUT_MS）
            limits: { bashTimeoutMs: options.bashTimeoutMs },
            // 有输出 = 还活着（心跳节流在 `throttleToolOutput`，每次调用各算各的）；
            // 正文流按 `createToolChunkStreamer` 的窗口合并（u10）
            ...(beatTool === undefined && chunkStream === undefined
                ? {}
                : {
                      onOutput: (chunk: Buffer, call: { toolCallId?: string }) => {
                          const info = beatInfo(call);
                          beatTool?.(info);
                          chunkStream?.push({ ...info, bytes: chunk });
                      },
                      ...(chunkStream === undefined
                          ? {}
                          : { onEnd: (call: { toolCallId?: string }) => chunkStream.end(beatInfo(call)) }),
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
    const askCancel = askCancelTool(options.ask, options.askOwner);
    if (askCancel !== undefined) extra[ASK_CANCEL_TOOL] = askCancel;
    // 域工具（journal / requirement_* / batch / work_artifact）不在这里：它们由
    // `@diy-agent/work-tools` 装配（装配方把两个 ToolSet 拼起来），通用工具包不依赖域包。
    if (options.code !== undefined) extra['run_code'] = runCodeTool(options.code);
    // 「自己截图自己看」：不给它这个入口，它会去 bash+curl 拼 raw API（实测过）。
    // 没有可用视觉模型时**不注册**；用户附件在主消息里只有描述 + path。
    if (options.readImage !== undefined) extra['read_image'] = readImageTool(options.readImage);

    const tools = buildTools({ cwd, extraTools: extra });
    // 投递层的唯一接线点：每个工具都挂同一个截断器（未超限时逐字符原样，不碰缓存）
    return options.toModelOutput === undefined ? tools : capEveryTool(tools, options.toModelOutput);
}
