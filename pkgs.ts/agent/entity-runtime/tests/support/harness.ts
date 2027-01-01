// chat.test.ts —— 房间（BotRuntime）的领域行为。
//
// 这里不碰 HTTP、不碰 SSE、不碰真模型：用内存 sqlite + 脚本化 run。
// 要锁的是「Chat 这一个概念」：路由、回合、结论、投递、成员覆盖。

import { botOf } from '@diy-agent/protocol';
import type { LanguageModelV3StreamPart, LanguageModelV3StreamResult, LanguageModelV3Usage } from '@ai-sdk/provider';
import { MockLanguageModelV3 } from 'ai/test';

import { runAgent, type RunOptions } from '@diy-agent/agent';
import type { Compactor } from '@diy-agent/agent';
import type { CompactSettings } from '@diy-agent/compaction';
import type { ToolSet } from 'ai';
import { JOURNAL_KINDS, type Store } from '../../src/db';
import type { ChatToolsOptions } from '../../src/tool-host';
import { openTestStore } from '../test-store';
import { testPricing, testProviderStrategies } from './inject';
import { BotRuntime } from '../../src/bot-runtime';
import { buildChatTools, chatToolsStopWhen } from '@diy-agent/chat-tools';
import { buildWorkTools } from '../../../work-tools/src/index';
import { ARTIFACT_KINDS } from '@diy-agent/work';
import type { AttachmentReader } from '@diy-agent/agent';
import type { AgentEvent, Bot, Item, Chat, ChatEvent } from '@diy-agent/agent';

export const BOT_A: Bot = {
    // 2026-12-16（#11）：bot id 与领域 id 脱钩 —— 夹具的 bot 有自己的 id（不再是 `chat:1`）
    id: 'bot:fixture-a',
    name: 'diy',
    color: '#111',
    persona: '工程视角',
    homeChatId: 'chat:1',
    modelKey: 'm-default',
};
export const BOT_B: Bot = {
    id: 'bot:b',
    name: 'notes',
    color: '#222',
    persona: '产品视角',
    homeChatId: 'chat:1',
    modelKey: 'm-default',
};
export const HUMAN = { id: 'human:我', name: '我', color: '#999', role: 'human' as const };
export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 等某个条件成立（缺省 1 秒）。
 *
 * ⚠️ **缺省值只是「正常情况下够用」，不是「性能预算」**：整套测试并行跑、同时还有
 * 生产实例在吃 CPU 时，一个本来 50ms 的轮次可能被挤到 1.2 秒 —— 于是偶发 `waitFor timeout`，
 * 而代码一行没改。2026-12-09 实测：同一份代码连跑三次，`session-identity` / `turn-exits`
 * 轮着红，单跑全绿。
 *
 * 所以超时判定用「**连续无进展**」而不是「总耗时」更合适；但那要每个用例给出进展信号。
 * 折中：缺省放宽到 5 秒（CI 上仍远小于整体超时），并在超时信息里带上等了多久 ——
 * 真的挂了时，报错里能看出是「一直没动」还是「差一点」。
 */
export async function waitFor(
    check: () => boolean | Promise<boolean>,
    timeout = 5000,
): Promise<void> {
    const startedAt = Date.now();
    while (!(await check())) {
        const waited = Date.now() - startedAt;
        if (waited > timeout) throw new Error(`waitFor timeout（等了 ${waited}ms，上限 ${timeout}ms）`);
        await sleep(5);
    }
}

export interface Harness {
    chat: BotRuntime;
    store: Store;
    spec: Chat;
    events: ChatEvent[];
    runs: string[];
    /** 每次 run 收到的上下文（与 `runs` 同序） */
    seen: RunOptions['messages'][];
    /** 每个 session 跑一轮时实际拿到的 modelKey（验证"换模型生效"） */
    models: string[];
    /**
     * `realAgent: true` 时每次真实模型调用（**拼好的请求**在 `doStreamCalls[0].prompt`）。
     * 与 `runs` / `seen` 同序。
     */
    modelCalls: MockLanguageModelV3[];
    items(): Item[];
    /** 直接订阅房间事件（无网络传输用） */
    subscribe(listener: (event: ChatEvent) => void): () => void;
    /** 用同一个 sqlite 重建房间（等价于重启进程） */
    rebuild(): Promise<Harness>;
}

/** 与 apps/diy 同一份装配：通用工具（chat-tools）+ 域工具（work-tools，注入域枚举） */
export function buildHarnessTools(options: ChatToolsOptions): ToolSet {
    const { onJournal, workItems, artifacts, workers, ...generic } = options;
    return {
        ...buildChatTools(generic),
        ...buildWorkTools({
            ...(onJournal === undefined ? {} : { onJournal }),
            journalKinds: JOURNAL_KINDS,
            ...(workItems === undefined ? {} : { workItems }),
            ...(artifacts === undefined ? {} : { artifacts }),
            ...(workers === undefined ? {} : { workers }),
            artifactKinds: ARTIFACT_KINDS,
        }),
    };
}

/** 夹具任务的编号：`tasks.number` 有 UNIQUE，多个房间要各占一个 */
let HARNESS_TASK_NUMBER = 1;

export async function makeChat(
    options: {
        hang?: boolean;
        reply?: (bot: Bot) => string;
        /** 这个房的那个 bot（2026-12-14 #73：成员表删了，单值） */
        botId?: string;
        store?: Store;
        /** 重启场景：用落库的那份 spec（名字/模型都是上次改过的值） */
        spec?: Chat;
        /** 自定义 run（要调工具的场景用：ask 挂起 / 取消） */
        run?: (input: RunOptions) => AsyncIterable<AgentEvent>;
        /**
         * 走**真 `runAgent`**，只把底层模型换成 mock。
         *
         * 为什么需要它：脚本化的 `run` 在 `RunOptions.messages` 处就把上下文截下来了，
         * 而那还是「session 交给 agent 的东西」，不是**拼好的请求**（system / 工具提示 /
         * 变量增量 / ai-sdk 的消息归一都还没发生）。要断言「模型真收到的那份 prompt」，
         * 就得让真 agent 跑完 `streamText`，只把 model 换成 mock ——
         * 断言点 = `mock.doStreamCalls[i].prompt`，零真实网络。
         *
         * 给了它就忽略 `reply` / `hang`：mock 一律回一句话（`mockReply`）后收尾。
         */
        realAgent?: boolean;
        /** `realAgent` 时 mock 回的正文（缺省「ok」） */
        mockReply?: string;
        /**
         * `realAgent` 时**自己给流**（要「模型真的调工具」的用例）：`call` = **这一轮里的第几步**（0 起，
         * 一步 = 一次 `doStream`）。不给就走 `textReply(mockReply)`。
         */
        mockStream?: (call: number) => LanguageModelV3StreamResult;
        /** 给了才有工具集（ask 工具需要在工具集里） */
        cwd?: string;
        /** 压缩策略（测手动压缩的并发 / 取消用，缺省走真摘要策略） */
        compactor?: Compactor;
        /** 压缩配置（测「改了 keepTurns 配置后换段仍强制 0 轮」用） */
        budget?: { keepTurns?: number };
        /** 压缩配置（Work #334 比例一对：测「轮首水位压 / 轮内护栏」用；默认 1M 窗口下永远摸不到） */
        compactSettings?: () => CompactSettings;
        /** 模型窗口（测轮内水位：得有个小窗口，否则触发线在 1M 附近摸不到） */
        windowTokens?: number;
        /** 缓存过期触发：TTL 估计（ms） */
        cacheTtlMsOf?: (modelKey: string) => number | undefined;
        /** 缓存 TTL 估计事实（#321 u3：来源 / f(gap) / 桶命中率） */
        cacheTtlFactsOf?: (modelKey: string) => import('@diy-agent/agent').CacheTtlFacts | undefined;
        /** 缓存过期触发的最少上下文 token */
        cacheCompactMinTokens?: number;
        /** 附件读法（缺省没有 —— 图上不了模型，正文后会带一行「未送达」） */
        readAttachment?: AttachmentReader;
        /** 当前有没有可用视觉模型（缺省查真实目录；测试里给常量，免得依赖真目录） */
        hasVision?: (modelKey: string) => boolean;
        /** ref → 路径；用户附件描述里给 read_image 用 */
        attachmentPath?: (ref: import('@diy-agent/attachment/types').AttachmentRef) => string | undefined;
        /** 呈现策略（默认 undefined = envelope-in-system） */
        presentationStrategy?: () => import('@diy-agent/context').PresentationStrategy | undefined;
        /** 上下文/缓存链路故障注入（混沌测试用） */
        contextFaults?: import('../../src/context-faults').ContextFaultDigest;
        /**
         * 身份表来源（缺省 = 角色表派生）。测**实例 id**（`bot-<领域>`）时传
         * `bots` 表那套 —— 与 server 的 `botIdentities()` 同口径。
         */
        bots?: (store: Store) => Bot[];
        /** 覆盖工具装配（模拟外部工具晚就绪等场景）；缺省 = `buildHarnessTools` */
        buildTools?: (options: ChatToolsOptions) => ToolSet;
        /** 外部工具就绪闸（如 MCP 后台连接）；缺省没有 */
        waitForToolsReady?: () => Promise<void>;
        /** 激活类通知合批窗口（ms；缺省用 BotRuntime 缺省 300ms；测试可给小的） */
        notifyBatchMs?: number;
    } = {},
): Harness {
    const store = options.store ?? openTestStore(':memory:');
    /*
     * 测试里的两个 fixture 直接写成 `bots` 行（2026-12-09：出生模板已删）——
     * 名字 / 颜色 / 人格 / 模型都是行上的字段，不再从模板派生。
     */
    const spec: Chat = options.spec ?? {
        id: 'chat:1',
        type: 'project',
        // 夹具的名字就叫 `diy`（= BOT_A.name）：bot 名字现在从依附对象现算（#11 起 domain_id 有值）
        data: { name: 'diy' },
        botId: options.botId ?? BOT_A.id,
    };
    const existing = new Set(store.listBots().map((row) => row.id));
    const roles = [BOT_A, BOT_B];
    const insert = store.db.prepare(
        'INSERT OR IGNORE INTO agent_bots (id, type, domain_id, model_key, color, instructions, root_dir) VALUES (?,?,?,?,?,?,?)',
    );
    // 身份表 2026-12-11（u249）删了：`bots.id` 不再外键到 `entities`，一行就是身份本身
    for (const bot of roles) {
        if (existing.has(bot.id)) continue; // 已存在的不覆盖：rebuild 要看得见「上次改过的模型」
        /*
         * A 就是被测房间的那行 bot（#11：归属看 `domain_id` —— 默认房 `chat:1`）；
         * B 没有领域（`type: 'assistant'`，不要求 root_dir）。
         * project bot 必须绑定目录（迁移 156）：A 的 root_dir 给测试目录。
         */
        const isProject = bot.id === BOT_A.id;
        insert.run(
            bot.id,
            isProject ? 'project' : 'assistant',
            isProject ? spec.id : null,
            bot.modelKey === '' ? null : bot.modelKey,
            bot.color,
            bot.persona,
            isProject ? '/tmp/harness-project' : null,
        );
    }
    /*
     * 房间**必须在域表里存在**（2026-12-11 改，u249）：`events` 的写入路径会先问
     * 「这个房存在吗」（`readEntity`），而它现在查的是 tasks / projects / flow_runs。
     *
     * 以前这里只插一行 `entities` 身份（省掉建项目，免得 `listChats()` 多出一个房间）。
     * 身份表删掉之后，夹具改用**一行 tasks**：它既回答「这个房存在」，又不会像 `projects`
     * 那样让「遍历所有房间投递」的用例多收到一条。
     */
    if (store.entityOf(spec.id) === undefined) {
        // 先项目后任务：`tasks.project_id` 还留着外键（u249 只删了指向身份表的那几条）
        store.db
            .prepare('INSERT OR IGNORE INTO work_projects (id, name, created_at) VALUES (?,?,?)')
            .run('proj:harness', '夹具项目', 0);
        const label =
            typeof spec.data['name'] === 'string'
                ? spec.data['name']
                : typeof spec.data['title'] === 'string'
                  ? spec.data['title']
                  : spec.id;
        store.db
            .prepare('INSERT OR IGNORE INTO work_works (id, number, title, project_id, created_at) VALUES (?,?,?,?,?)')
            .run(spec.id, HARNESS_TASK_NUMBER++, label, 'proj:harness', 0);
    }
    // 成员不落库（2026-12-10 起 `room_members` 已退役）：名单走 `spec.members`，不用写一遍。

    const events: ChatEvent[] = [];
    const listeners = new Set<(event: ChatEvent) => void>();
    const runs: string[] = [];
    const models: string[] = [];
    /** 每次 run 收到的 reasoningEffort（u32：改 effort 时断言它真的传进了 run） */
    const efforts: string[] = [];
    /** 每次 run 拿到的上下文（信封判据就取在它上面，见 chat-envelope.test.ts） */
    const seen: RunOptions['messages'][] = [];
    /** `realAgent` 模式下每次真实的模型调用（断言点：拼好的请求就在这） */
    const modelCalls: MockLanguageModelV3[] = [];

    const mockUsage: LanguageModelV3Usage = {
        inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 5, text: 5, reasoning: 0 },
    };
    /** 一次「只说一句话然后收尾」的模型响应（ai-sdk v3 stream parts） */
    const textReply = (text: string): LanguageModelV3StreamResult => ({
        stream: new ReadableStream<LanguageModelV3StreamPart>({
            start(controller) {
                controller.enqueue({ type: 'stream-start', warnings: [] });
                controller.enqueue({ type: 'text-start', id: 't' });
                controller.enqueue({ type: 'text-delta', id: 't', delta: text });
                controller.enqueue({ type: 'text-end', id: 't' });
                controller.enqueue({
                    type: 'finish',
                    finishReason: { unified: 'stop', raw: 'stop' },
                    usage: mockUsage,
                });
                controller.close();
            },
        }),
    });

    /**
     * 真 `runAgent` + mock 模型：把 `run` 换成它，断言点就从
     * `RunOptions.messages`（session 交出来的东西）前移到 `doStreamCalls[i].prompt`
     * （**真正拼好的、上游收到的**那份请求）。
     */
    const realRun = async function* (input: RunOptions): AsyncIterable<AgentEvent> {
        runs.push(input.bot.name);
        models.push(input.modelKey);
        efforts.push(input.reasoningEffort ?? '');
        seen.push(input.messages);
        /*
         * `mockStream` 的序号是**这一轮里的第几步**（不是第几个模型）：
         * 同一个 mock 实例在一步多调里会被反复 `doStream`，拿 `modelCalls.length` 当序号会一直停在 0。
         */
        let step = 0;
        const model = new MockLanguageModelV3({
            provider: 'stub',
            modelId: input.modelKey,
            doStream: () => {
                const index = step;
                step += 1;
                return Promise.resolve(options.mockStream?.(index) ?? textReply(options.mockReply ?? 'ok'));
            },
        });
        modelCalls.push(model);
        // 只换 model；其余（system / 工具 / 变量增量 / steering）全走真路径
        yield* runAgent({ ...input, model });
    } as (input: RunOptions) => AsyncIterable<AgentEvent>;

    const scripted = async function* (input: RunOptions): AsyncIterable<AgentEvent> {
        runs.push(input.bot.name);
        models.push(input.modelKey);
        efforts.push(input.reasoningEffort ?? '');
        seen.push(input.messages);
        const turnId = input.turnId ?? 'turn';
        yield { seq: 1, type: 'run.started', turnId, messageId: `msg-${runs.length}` };
        await sleep(5);
        if (options.hang === true) {
            while (!input.signal.aborted) await sleep(2);
            yield { seq: 2, type: 'run.failed', turnId, message: 'aborted' };
            return;
        }
        const text = options.reply?.(input.bot) ?? `${input.bot.name} 的回复`;
        yield { seq: 2, type: 'text.delta', messageId: `msg-${runs.length}`, delta: text };
        input.onStepTranscript?.([{ role: 'assistant', content: [{ type: 'text', text }] }]);
        // 收尾事实必须发：真 agent 一定会给（`agent.ts` 末尾），脚本 run 不给的话
        // 这一轮会被判成 `unknown`（没收到收尾信号 = 按失败处理），于是结论发不出去。
        // 要演截断的测试自己发 `finishReason: 'length'`。
        yield {
            seq: 3,
            type: 'run.finished',
            turnId,
            finishReason: 'stop',
            steps: 1,
            maxOutputTokens: input.maxOutputTokens ?? 0,
        };
        yield { seq: 4, type: 'message.completed', messageId: `msg-${runs.length}` };
        yield { seq: 5, type: 'run.completed', turnId };
    } as (input: RunOptions) => AsyncIterable<AgentEvent>;
    const run = options.run ?? (options.realAgent === true ? realRun : scripted);

    const chat = await BotRuntime.create({
        spec,
        pricing: testPricing,
        providerStrategies: testProviderStrategies,
        store,
        // 工具装配要全量 store（域表读写），核心逻辑只走 `store`（CoreStore）
        domainStore: store,
        // 通用工具（chat-tools）+ 域工具（work-tools）组装成一个 ToolSet（与 apps/diy 一致）
        buildTools: options.buildTools ?? buildHarnessTools,
        ...(options.waitForToolsReady === undefined ? {} : { waitForToolsReady: options.waitForToolsReady }),
        ...(options.notifyBatchMs === undefined ? {} : { notifyBatchMs: options.notifyBatchMs }),
        // 与 apps/diy 装配一致：工具与其停止条件一起注入（核心引擎不认 ask / loop_report 这些具体工具）
        stopWhen: chatToolsStopWhen,
        // 与 server 一致：每次实时读库（改名 / 换模型这类改动才看得见）
        // 身份：fixture 里那两个用它们的名字（与 server 一样「名字现算不存」）；
        // 其余行退成 `bot`（用户 2026-12-09：本 chat 里就叫 bot）
        bots: () =>
            options.bots === undefined
                ? (() => {
                      const chats = new Map(store.listChats().map((chat) => [chat.id, chat] as const));
                      return store.listBots().map((row) => {
                          const fixture = roles.find((bot) => bot.id === row.id);
                          // 名字与 server 同一口径：依附对象的名字；认不出退成 `bot`
                          const chat = chats.get(row.domainId ?? '');
                          const label = chat === undefined ? '' : String(chat.data['name'] ?? chat.data['title'] ?? '');
                          return botOf(row, label !== '' ? label : (fixture?.name ?? 'bot'), {
                              color: fixture?.color,
                              instructions: fixture?.persona,
                          });
                      });
                  })()
                : options.bots(store),
        emit: (event) => {
            events.push(event);
            for (const listener of listeners) listener(event);
        },
        run,
        ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
        ...(options.compactor === undefined ? {} : { compactor: options.compactor }),
        ...(options.budget === undefined ? {} : { budget: options.budget }),
        ...(options.compactSettings === undefined ? {} : { compactSettings: options.compactSettings }),
        ...(options.windowTokens === undefined ? {} : { windowTokens: options.windowTokens }),
        ...(options.cacheTtlMsOf === undefined ? {} : { cacheTtlMsOf: options.cacheTtlMsOf }),
        ...(options.cacheTtlFactsOf === undefined ? {} : { cacheTtlFactsOf: options.cacheTtlFactsOf }),
        ...(options.cacheCompactMinTokens === undefined
            ? {}
            : { cacheCompactMinTokens: options.cacheCompactMinTokens }),
        ...(options.readAttachment === undefined ? {} : { readAttachment: options.readAttachment }),
        ...(options.hasVision === undefined ? {} : { hasVision: options.hasVision }),
        ...(options.attachmentPath === undefined ? {} : { attachmentPath: options.attachmentPath }),
        ...(options.presentationStrategy === undefined ? {} : { presentationStrategy: options.presentationStrategy }),
        ...(options.contextFaults === undefined ? {} : { contextFaults: options.contextFaults }),
    });

    return {
        chat,
        store,
        spec,
        events,
        runs,
        seen,
        models,
        efforts,
        modelCalls,
        // 模拟进程重启：同一个 store 重新装配一个 BotRuntime（房间元数据也从库里读）
        rebuild: () =>
            makeChat({ ...options, store, spec: store.listChats().find((chat) => chat.id === spec.id) ?? spec }),
        items: () => store.itemsOf(spec.id, 0),
        subscribe: (listener) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
        },
    };
}
