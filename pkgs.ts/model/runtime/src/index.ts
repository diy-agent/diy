// index.ts —— 模型接入（`@diy-agent/model-runtime`，2026-12-14 #73 批 2 从 entity-runtime 拆出）：
// **目录与 key 都从 model.yaml 来**（`@diy-agent/model-catalog`），
// provider 的私有请求头从 `@diy-agent/llm-provider/strategies` 来。
//
// 为什么单独成包：它**不依赖任何 store**（不碰 sqlite、不碰会话），所以「内存 bot」
// 只用「这个包 + 一个内存 store」就能跑 —— 迁移阶段的临时 bot 只需要这两样。
// 以前它住在 `entity-runtime` 里，而那个包连带 sqlite，等于「要读个模型配置得拉进一个库」。
//
// 本文件里**没有任何 provider 名单**：加一个 provider = 改 `model.yaml` / `providers.custom.yaml`，
// 不改代码。原先的 `PROVIDER_API` / `PROVIDER_ENV` 两张表就是「加 provider 要改服务端代码」的
// 由来 —— 它们与 `model.yaml` 各自演进，迟早对不上（而且没有一条测试能发现对不上）。
//
// 三件事分家（与两个包各自的边界一致）：
//   · **数据**（端点 / 模型 id / 上限 / 价目 / 账号名）：`@diy-agent/model-catalog`（不含 key 值）；
//   · **key 值**：单独一条 `readAccountValue()`，用完不打印；
//   · **provider 私有约定**（目前只有 opencode 的 session header）：
//     `@diy-agent/llm-provider/strategies`，按 **provider id** 查表。
//
// 唯一留在本文件里的常量是「场景缺省输出上限」—— 那是**我们的策略**，不是上游的事实。

import { setDefaultResultOrder } from 'node:dns';
import { setDefaultAutoSelectFamily } from 'node:net';
import { dirname, join } from 'node:path';

import { createOpenAICompatible } from '@ai-sdk/openai-compatible';

import { wrapFetchWithRequest, wrapFetchWithTiming, type TimingSink } from './timing';

export { ModelUnavailableError, type ModelUnavailableReason } from './errors';

// 四时刻观测（原 `entity-runtime/src/llm-timing.ts`）也属这个包：它就是挂在 fetch 那一层的请求观测，
// 与「怎么拿到一个 provider 实例」是同一件事。
export { wrapFetchWithRequest, wrapFetchWithTiming, type LlmTiming, type TimingSink } from './timing';

import { providerStrategyFor } from '@diy-agent/llm-provider/strategies';
import {
    availableProviders,
    canSeeImages,
    effectiveMaxOutputTokens,
    listAccountStates,
    loadCatalog,
    lookupCatalogModel,
    readAccountValue,
    readDefaultModel,
    readVisionModel,
    type ModelCatalogCost,
    type ModelCatalogEntry,
} from '@diy-agent/model-catalog';
import { ModelUnavailableError } from './errors';
import type { ModelCatalogModel, ModelCatalogProvider, ModelCostView } from '@diy-agent/protocol';
import type { LanguageModel } from 'ai';

// 本机网络：IPv6 自动选择会挂（fetch/undici 连接超时），强制 IPv4
setDefaultResultOrder('ipv4first');
setDefaultAutoSelectFamily(false);

export interface ParsedModelKey {
    account: string;
    provider: string;
    model: string;
}

/**
 * 三段式 `account@provider/model` 解析。
 *
 * **格式不对就抛**（旧版会静默退回某个写死的默认模型）：退回意味着用**别人的账号**去发请求，
 * 而账目、限流、缓存全部记在那个账号上 —— 这种「看起来还能用」的错误最难查。
 */
export function parseModelKey(value: string): ParsedModelKey {
    const at = value.indexOf('@');
    const slash = value.indexOf('/', at + 1);
    if (at <= 0 || slash <= at + 1 || slash === value.length - 1) {
        throw new Error(`模型标识不合法：${JSON.stringify(value)}（应形如 account@provider/model）`);
    }
    return { account: value.slice(0, at), provider: value.slice(at + 1, slash), model: value.slice(slash + 1) };
}

/**
 * model.yaml 的路径（两档，优先级从高到低）：
 *   1. `DIY_MODEL_CONFIG` —— 显式文件（diy2 用它把「本实例的数据根」投影进来）；
 *   2. `DIY_HOME/model.yaml` —— 仓库口径：数据根下的配置（diy-app 的 AppConfig.diyHome 同一口径）。
 *   3. 都没有 → `undefined`：**不读任何文件**（key 只能从 env 拿）。
 *
 * 为什么必须参数化（##dev-app 构建对齐）：写死 `~/.diy/model.yaml` 时，把数据根换成
 * `run/diy-app/lab` 只隔离了 sqlite，配置仍读生产真账号 —— 「隔离」是假的：lab 里的实验
 * 会用生产 key，而任何人以为自己在沙箱里。
 *
 * 为什么删掉「回落 `~/.diy/model.yaml`」这一档（2026-11-23）：后两档（env 缺省 / 数据根缺省）
 * 只要有一档回指生产，隔离就是假的。测试实例应当**完整依赖自己的数据根**：缺配置就报「缺 key」。
 * 开发期由 lab 种子脚本（仓内 `scripts/`，仅开发）把 `~/.diy` 的配置填充进去（准备动作，不是运行时
 * 查找）；**发布产物不依赖它** —— 全新数据根在「设置 → 模型」页里就能配出来。
 */
export function modelConfigPath(env: NodeJS.ProcessEnv = process.env): string | undefined {
    const explicit = env['DIY_MODEL_CONFIG']?.trim();
    if (explicit !== undefined && explicit !== '') return explicit;
    const home = env['DIY_HOME']?.trim();
    if (home !== undefined && home !== '') return join(home, 'model.yaml');
    return undefined;
}

/**
 * 模型目录根 = `model.yaml` 所在目录。
 *
 * `@diy-agent/model-catalog` 是按**目录**读的（`<home>/model.yaml` + `<home>/providers.custom.yaml`
 * + `<home>/data/models.dev.json`），而 diy2 的配置入口是「一个文件」（`DIY_MODEL_CONFIG`）。
 * 两者的连接点就是 `dirname` —— 所以这三个文件必须落在同一目录（`sha.sh sync` 与
 * `~/.diy/` 都是这个布局）。
 */
export function modelHome(env: NodeJS.ProcessEnv = process.env): string | undefined {
    const path = modelConfigPath(env);
    return path === undefined ? undefined : dirname(path);
}

/**
 * 目录快照的位置（`<home>/data/models.dev.json`）。
 *
 * 给「缺没缺快照」一个唯一口径：缺快照 = 标准 provider 全部没有规格，而这要从界面看得见
 * （静默回落到别的目录才是错的）。
 */
export { snapshotAvailable, snapshotPath } from '@diy-agent/model-catalog';

/** 「本实例没有模型配置」的统一话术（`undefined` 数据根的三个出口共用） */
const NO_MODEL_HOME = '本实例没有模型配置：需要 DIY_HOME（数据根，含 model.yaml）或 DIY_MODEL_CONFIG';

/** 「本实例没有模型配置」时给用户的下一动作 —— 必须能在应用内完成（发布产物没有仓库脚本） */
const NO_MODEL_HOME_HINT = '在应用「设置 → 模型」里填 provider 与 key（会写到 <数据根>/model.yaml）';

/** 对话场景的输出上限缺省（对齐老路径 `local-agent.ts` 的 16384 场景缺省） */
export const DEFAULT_MAX_OUTPUT_TOKENS = 16_384;

/**
 * 本轮要发出去的 `max_tokens`。
 *
 * **为什么必须显式发**：不发就是吃服务端缺省（远小于上下文能吃的量）。模型写到一半被砍断时，
 * 流里只表现为 `finishReason: "length"` —— 不设值又不在收尾处读 finishReason，
 * 症状就是「执行一半就停下，UI 却显示完成」（`##429` 在老路径修过一次，迁移时丢了）。
 *
 * 优先级：env `DIY_LOCAL_MAX_OUTPUT_TOKENS` > 调用方传入 > **目录里该模型的 `limit.output`**
 * > 场景缺省。
 *
 * 中间那一档原先是一张写着「deepseek 8192」的硬编码表 —— 那张表挂在一个**目录里已经不存在**的
 * 模型 id 上（`deepseek-chat`），于是新模型（`deepseek-v4-pro`）反而被按 8192 截断：
 * 陈旧的真相比没有真相更糟。现在上限跟着模型走（models.dev 的 `limit.output`），
 * 想临时收窄用 env。
 */
export function maxOutputTokensOf(modelKey: string, explicit?: number, env: NodeJS.ProcessEnv = process.env): number {
    const fromEnv = Number.parseInt(env['DIY_LOCAL_MAX_OUTPUT_TOKENS'] ?? '', 10);
    if (Number.isFinite(fromEnv) && fromEnv >= 1) return Math.floor(fromEnv);
    if (explicit !== undefined && Number.isFinite(explicit) && explicit >= 1) return Math.floor(explicit);
    // 算上限**不许抛**：这是「算一个缺省值」的函数，测试 / 无目录房间里的 modelKey 可以是任意
    // 占位串（`'m'`）。真正拿它去建模型的是 `modelOf`，那里才该响亮失败。
    const key = maybeParseModelKey(modelKey);
    return key === undefined
        ? DEFAULT_MAX_OUTPUT_TOKENS
        : effectiveMaxOutputTokens(catalogEntry(key, env), DEFAULT_MAX_OUTPUT_TOKENS);
}

/**
 * 该模型的**上下文窗口**（token）。未知 = undefined（**不猜**）。
 *
 * 压缩判据的唯一输入：触发线与保留量都由它派生（见 compaction.ts）。猜一个窗口的后果是
 * 「要么永远不触发、要么一上来就把历史压光」—— 两种都比不压更难查。
 */
export function contextWindowOf(modelKey: string, env: NodeJS.ProcessEnv = process.env): number | undefined {
    const key = maybeParseModelKey(modelKey);
    if (key === undefined) return undefined;
    const window = catalogEntry(key, env)?.contextWindow;
    return window !== undefined && window > 0 ? window : undefined;
}

/** `parseModelKey` 的容错版（算缺省值时用）：格式不对 = undefined，不抛 */
function maybeParseModelKey(value: string): ParsedModelKey | undefined {
    try {
        return parseModelKey(value);
    } catch {
        return undefined;
    }
}

/**
 * 目录里的一条（**必须 providerId + modelId 同时匹配**）。
 *
 * 同一个 modelId 可能挂在多个 provider 下（`deepseek-v4-pro` 直连与网关都有），只按 modelId
 * 找会拿到别人的 baseURL ⇒ 请求发到错的端点，上游不回应（实测表现就是「请求超时」）。
 */
function catalogEntry(key: ParsedModelKey, env: NodeJS.ProcessEnv): ModelCatalogEntry | undefined {
    const home = modelHome(env);
    if (home === undefined) return undefined;
    return loadCatalog(home, { env }).find((entry) => entry.providerId === key.provider && entry.modelId === key.model);
}

/**
 * 这个模型在目录里的价目（算钱用）。
 *
 * 为什么不从 catalog 直接取：价目只是**一半** —— 另一半是模型族自己的计价规则（DeepSeek 峰谷），
 * 而双者已经一起住 `@diy-agent/llm-provider/cost`。这里只把「模型键 → 价目」这一跳接上，
 * 算钱一律走 `costOf`，不让调用方自己乘除 1e6。
 *
 * 找不到模型 / 没配价目 ⇒ `undefined`（调用方不写 0，那是「免费」的意思）。
 */
export function modelRatesOf(
    modelKey: string,
    env: NodeJS.ProcessEnv = process.env,
): { providerId: string; modelId: string; cost?: ModelCatalogCost } | undefined {
    const key = maybeParseModelKey(modelKey);
    if (key === undefined) return undefined;
    const entry = catalogEntry(key, env);
    if (entry === undefined) return undefined;
    return {
        providerId: entry.providerId,
        modelId: entry.modelId,
        ...(entry.cost === undefined ? {} : { cost: entry.cost }),
    };
}

/**
 * 这个模型的**输入模态支不支持图**（`catalog-vision` 的能力位）。
 *
 * 判据故意保守：目录里没标 ⇒ 一律当「不收」（`canSeeImages` 的原话）。
 * 往一个不收图的上游塞 image part，换回来的是 400 —— 用户看到的是一条报错，
 * 而「先按文字发 + 说明一句」至少这一轮还能答。
 */
export function acceptsImagesOf(modelKey: string, env: NodeJS.ProcessEnv = process.env): boolean {
    const key = maybeParseModelKey(modelKey);
    if (key === undefined) return false;
    return canSeeImages(catalogEntry(key, env));
}

/** 这个模型可选的 reasoning effort 档位（models.dev `reasoning_options`；没有 = []） */
export function reasoningEffortsOf(modelKey: string, env: NodeJS.ProcessEnv = process.env): readonly string[] {
    const key = maybeParseModelKey(modelKey);
    if (key === undefined) return [];
    return catalogEntry(key, env)?.reasoning?.efforts ?? [];
}

/** 取某账号的 key；失败时把「数据根在哪」带进错误（否则只看到「没有这个账号」） */
function accountKey(home: string, key: ParsedModelKey, env: NodeJS.ProcessEnv): string {
    try {
        return readAccountValue(home, key.provider, key.account, { env });
    } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause);
        throw new Error(`取不到 ${key.provider}/${key.account} 的 key：${message}（数据根 ${home}）`);
    }
}

/**
 * 收到一次请求体的三段（u142 的入口）。
 *
 * 只给**原文三段**，摘要（指纹 / 逐条 / 分节）由 `llm-content.ts` 的 `digestRequest` 算 ——
 * 保持「provider 只交原料、诊断逻辑在诊断模块」这条分工（与 `onTiming` 一致）。
 */
export type RequestDigestSink = (body: {
    readonly at: number;
    readonly system?: string | undefined;
    readonly messages: readonly unknown[];
    readonly tools?: unknown;
}) => void;

export interface ModelOptions {
    /**
     * 会话 id（provider 的会话路由 / 亲和键；opencode 网关缺了它直接 400 `MissingSessionID`）。
     * 真源在调用方（session 用 bot id），本文件**不推算**。
     */
    sessionId?: string;
    /** 注入的环境（测试用；缺省 `process.env`） */
    env?: NodeJS.ProcessEnv;
    /**
     * 每次模型请求的四个时刻（请求发出 → 响应头 → 首块 → 末块）。
     *
     * 由 agent 层挂上来：它知道这一轮是谁（turnId），provider 层只负责量。
     * 不传 = 不量（测试 / 一次性调用不该被观测逻辑拖累）。
     */
    onTiming?: TimingSink;
    /**
     * 每次模型请求的三段摘要（system / tools / messages 的字节数与指纹）—— u142。
     *
     * 与 `onTiming` 同一个模式：agent 层知道这是哪一轮哪个人，provider 层只负责记。
     * **不传 = 不记**（测试 / 一次性调用不该被观测逻辑拖累）。
     *
     * 为什么记摘要而不是全文：一次请求 800KB，一天几个 G，而且里面有用户原话与工具输出
     * —— 属于会话数据，不该抄第二份（`case-capture.ts` 同一纪律）。要看全文另有开关。
     */
    onRequest?: RequestDigestSink;
    /**
     * 包在**最底层** fetch 外面的装饰器（缺省不装 = 产品路径零行为变化）。
     *
     * 为什么留这个槽：dev 的混沌注入（`apps/diy2/server/dev-chaos.ts`）要造 HTTP 级故障，
     * 而它只能从 fetch 这一层下手 —— provider 这一层是唯一同时被 diy2 与测试共用、
     * 又刚好在「真正的 fetch」正上方的位置。装着它的人只有 dev 入口；生产入口永远不传。
     *
     * 签名收 `next` 收 `next` 再返回一个新 fetch：这样装饰器可以**选择不包**
     * （返回原 fetch），而不用关心本次请求要不要注入 —— 判定在装饰器内部。
     */
    decorateFetch?: (next: typeof globalThis.fetch) => typeof globalThis.fetch;
}

/**
 * `account@provider/model` → ai-sdk 的 `LanguageModel`。
 *
 * 仍然用 `@ai-sdk/openai-compatible` 建模型（不是 `@diy-agent/llm-provider` 的 `LlmPort`）：
 * 本包的 agent 要的是 ai-sdk 的 `streamText` 全套钩子（`prepareStep` 每步注入变量增量 /
 * `onStepFinish` 回传 transcript / steering），而 `LlmPort` 是「文本 + 工具」的窄接口，
 * 换过去会把动态上下文这条链路拆掉。这里接的是它的**策略层**（header / 端点规则），
 * 不是它的传输层 —— 各取所长。
 */
export function modelOf(modelKey: string, options: ModelOptions = {}): LanguageModel {
    const env = options.env ?? process.env;
    const home = modelHome(env);
    if (home === undefined) throw new Error(`${NO_MODEL_HOME}；${NO_MODEL_HOME_HINT}`);
    // 空 key = 「用这个数据根的默认模型」。**解析放在这里、而不是写在行里**：房间 / bot 的行
    // 比配置活得久（配置常是后补的，行是先建的），把默认值抄进行里 =「配好了还得逐个房间改」。
    const resolved = modelKey.trim() === '' ? defaultModelKeyOf(env) : modelKey;
    if (resolved === undefined) {
        throw new Error(
            `没有指定模型，且 ${home}/model.yaml 里没有 defaultModel（不会去别处找）` +
                `，也没配账号 —— 在应用「设置 → 模型」里配一家 provider 与账号`,
        );
    }
    const key = parseModelKey(resolved);
    const lookup = lookupCatalogModel(home, key.provider, key.model, { env });
    if (lookup.state === 'missing') {
        throw new ModelUnavailableError({
            providerId: key.provider,
            modelId: key.model,
            reason: 'missing',
            message:
                `模型目录里没有 ${key.provider}/${key.model}（数据根 ${home}：` +
                'model.yaml 没配这个 provider，或 providers.custom.yaml / models.dev 快照里没有这个模型）',
        });
    }
    if (lookup.state === 'disabled') {
        const why =
            lookup.reason === 'excluded'
                ? 'model.yaml 的 filter.exclude 把它关了'
                : '不在 model.yaml 的 filter.include 白名单里';
        throw new ModelUnavailableError({
            providerId: key.provider,
            modelId: key.model,
            reason: 'disabled',
            message: `模型 ${key.provider}/${key.model} 未启用，禁止使用（${why}）。在「模型设置」里启用后重试。`,
        });
    }
    const entry = lookup.entry;
    const apiKey = accountKey(home, key, env);
    // 只有网关**强制**的 header 走 provider strategy（目前只有 opencode 的
    // `x-opencode-session`）。按 provider id 查表，未知 provider = 标准 OpenAI-compatible。
    const strategy = providerStrategyFor(key.provider);
    const headers =
        strategy?.transformHeaders?.(
            {},
            options.sessionId === undefined ? {} : { sessionId: options.sessionId },
        ) ?? {};
    /**
     * 请求体摘要（u142）：在 **fetch 层**读请求体。
     *
     * ⚠️ 这里踩过一个坑，写下来免得再犯：`providers.ts` 用的是
     * **`@ai-sdk/openai-compatible`** 的 `createOpenAICompatible`，它**没有 `traffic` 参数**。
     * 我先照着 `@diy-agent/llm-provider` 的同名函数加了 `traffic: {...}` —— TS 没报错
     * （多传的属性被静默丢掉），于是 `push` 永远不会被调用，真机几次一条记录都没有。
     * 探针打出 P0=1（modelOf 收到）/ P1=1（sink 建了）/ **P2=0（sink 从没被调）** 才定位到。
     *
     * 正确做法与本文件已有的 `onTiming` 一致：**包 fetch**。ai-sdk 真正调用的就是它。
     */
    // 最底层：dev 的故障注入（不传就还是 `globalThis.fetch` 本身，逐字节同一个引用）
    const baseFetch = options.decorateFetch === undefined ? globalThis.fetch : options.decorateFetch(globalThis.fetch);
    const timingFetch = options.onTiming === undefined ? undefined : wrapFetchWithTiming(baseFetch, options.onTiming);

    /**
     * 两层包装都挂在 `fetch` 上（`createOpenAiCompatible` 只接受一个 fetch 实现）。
     * 先包 timing，再在外层包请求摘要 —— 两者都是旁路，顺序不影响结果。
     */
    const finalFetch =
        options.onRequest === undefined
            ? timingFetch
            : wrapFetchWithRequest(timingFetch ?? baseFetch, options.onRequest);

    const provider = createOpenAICompatible({
        name: key.provider,
        baseURL: entry.baseURL,
        apiKey,
        ...(Object.keys(headers).length === 0 ? {} : { headers }),
        ...(finalFetch === undefined ? {} : { fetch: finalFetch }),
    });
    return provider(key.model) as unknown as LanguageModel;
}

// ── 目录 → UI 视图（选模型器 / 新建房间的缺省模型）──────────────────
//
// 为什么视图由这里出而不是界面自己写一张表：界面表（`entity-chat/src/models.ts` 的
// `PROVIDERS`）是**第三份**真源，还带价目与上下文窗口 —— 它跟 model.yaml 各自演进，
// 结果就是「界面上能选、服务端发不出去」或者反过来。数据只走一条路：
// model.yaml →（本函数）→ `diy2.models.list` → 界面。

// 视图形状住在 `@diy-agent/protocol`（服务端与界面共用一份）：
// `ModelCostView` / `ModelCatalogModel` / `ModelCatalogProvider`。这里只做别名，
// 免得「界面定义一遍、服务端定义一遍」再漂一次 —— 那正是这次要消掉的问题。
export type ModelView = ModelCatalogModel;
export type ProviderView = ModelCatalogProvider;
export type { ModelCostView };

/**
 * 模型目录的 UI 视图：按 provider 分组，provider 按 id 排序、模型保持目录顺序（价目升序）。
 *
 * 只含「配了账号 + 有 baseURL」的 provider —— 与能不能真发请求同一判据（`loadCatalog` 的过滤）。
 */
export function modelProviders(env: NodeJS.ProcessEnv = process.env): ProviderView[] {
    const home = modelHome(env);
    if (home === undefined) return [];
    const accountsByProvider = new Map(listAccountStates(home).map((item) => [item.providerId, item.accounts]));
    const grouped = new Map<string, ProviderView>();
    /**
     * 用 `availableProviders`（**含被 filter 关掉的**）而不是 `loadCatalog`（只含启用的）：
     * 模型面板要给每一行画「启用」开关 —— 关掉的模型必须还看得见，否则关完就再也打不开了。
     */
    for (const provider of availableProviders(home, { env })) {
        // 与能不能真发请求同一判据：没 baseURL 或没配账号就不进「现在能选什么」
        if (provider.api === undefined) continue;
        const accounts = accountsByProvider.get(provider.providerId) ?? [];
        if (accounts.length === 0) continue;
        grouped.set(provider.providerId, {
            id: provider.providerId,
            name: provider.name,
            api: provider.api,
            ...(provider.npm === undefined ? {} : { npm: provider.npm }),
            accounts: accounts.map((account) => ({ name: account.name, configured: account.configured })),
            models: provider.models.map((model) => ({
                id: model.id,
                name: model.name,
                ...(model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow }),
                ...(model.maxOutputTokens === undefined ? {} : { maxOutputTokens: model.maxOutputTokens }),
                ...(model.cost === undefined ? {} : { cost: model.cost }),
                ...(model.reasoning === undefined ? {} : { reasoning: model.reasoning }),
                ...(model.capabilities === undefined ? {} : { capabilities: model.capabilities }),
                enabled: model.enabled,
            })),
        });
    }
    return [...grouped.values()].sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * `model.yaml` 里写的默认模型（`defaultModel`）；没写 = undefined（**不猜**）。
 *
 * 猜（"第一个 provider 的第一个模型"）会让「换一台机器 → 默认模型变了」变得无法解释。
 */
/**
 * 「这次真正用的是哪个模型」—— 空 key（房间没写）= 数据根的 `defaultModel`。
 *
 * 为什么要单独一个函数：`modelOf()` 会把空 key 解析成默认模型，但它**不告诉你解析成了什么**。
 * 于是四时刻日志里 `modelKey` 记的是空串（2026-11-30 实测），排障时对不上「到底哪个模型慢」。
 * 这个函数只做解析、不建实例、不抛（解析不出来就原样返回，日志里至少不是空的）。
 */
export function effectiveModelKeyOf(modelKey: string, env: NodeJS.ProcessEnv = process.env): string {
    const trimmed = modelKey.trim();
    if (trimmed !== '') return trimmed;
    return defaultModelKeyOf(env) ?? modelKey;
}

export function defaultModelKeyOf(env: NodeJS.ProcessEnv = process.env): string | undefined {
    const home = modelHome(env);
    return home === undefined ? undefined : (readDefaultModel(home) ?? undefined);
}

/** `model.yaml` 顶层的全局视觉模型；没配 = undefined（**不猜**） */
export function visionModelKeyOf(env: NodeJS.ProcessEnv = process.env): string | undefined {
    const home = modelHome(env);
    return home === undefined ? undefined : (readVisionModel(home) ?? undefined);
}

/**
 * 这次读图实际用哪个模型。
 *
 * 优先级（2026-12-07 用户定）：
 *   ① `model.yaml` 的 `visionModel`（全局唯一）；
 *   ② 当前模型，如果它 `attachment: true`；
 *   ③ 都没有 ⇒ undefined（调用方**不注册 read_image**，不是注册后再报错）。
 *
 * 配置了 `visionModel` 但它不是 image-capable ⇒ 也不回退当前模型：配置错误必须
 * 显式暴露；调用方据此不注册工具。
 */
export function effectiveVisionModelKeyOf(
    currentModelKey: string,
    env: NodeJS.ProcessEnv = process.env,
): string | undefined {
    const configured = visionModelKeyOf(env);
    if (configured !== undefined) {
        return acceptsImagesOf(configured, env) ? configured : undefined;
    }
    return acceptsImagesOf(currentModelKey, env) ? currentModelKey : undefined;
}
