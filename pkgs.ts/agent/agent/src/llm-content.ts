// llm-content.ts —— 一次 LLM 请求**实际发出去了什么**：正文（GenAI semconv）+ 请求构成。
//
// ── 为什么要有它（用户 2026-12-06）──
//   观测出口只走标准协议（OTLP + GenAI semconv），UI 全在 dev 侧；那么「这条 trace 里
//   模型到底收到了什么」必须在 span 上能看见，否则外部的 AI 面板只是些好看的时长柱。
//   用户明确选了 **连正文一起**（不是只要字节数），所以这里默认带 `gen_ai.input.messages`
//   / `gen_ai.output.messages`，并用标准开关控制（见下面的三级裁决）。
//
// ── 与 46 房 `request-log.ts` 的关系 ──
//   那套算法（三段切分 / 指纹 / system 按小节切 / 每条 80 字预览）是他们的，本文件**复用思路**
//   但修了他们两个已知缺陷：
//     1. 他们的 `bytes` 是 `.length`（UTF-16 code unit），中文会低估约 3 倍 —— 这里一律
//        utf8 真字节（`TextEncoder` 编码长度），键名保留 `*_bytes` 就是真字节；
//     2. 他们的 `tools[].name` 取 `tool.name` 恒空（ai-sdk 请求体是数组，名字在
//        `tools[i].function.name`）—— 这里按 schema 挖。
//   落点也不同：他们落会话日志（`diy2.chat.requests`，2026-12-11 已下线），这里落 span 属性 ——
//   现在**只有**这一条（会话日志里的 `request` 记录已移出，见 2026-12-11 的卡顿调查）。
//
// ── 纪律 ──
//   · **永不抛**：挂在 fetch 热路径上，观测失败不许让请求失败；
//   · **开关关 = 完全不抓**（连 JSON 都不解析）：production 缺省关，不开就不该有开销；
//   · 属性值只能是 JSON **字符串**（OTel 的属性不支持对象数组），这是 semconv 的规定形状。

import { sha256Hex } from './sha256';

/** UTF-8 真字节数（不依赖 node:buffer —— 本模块在 `@diy-agent/agent` 的 `.` 入口里可达） */
const UTF8 = new TextEncoder();
function byteLengthOf(text: string): number {
    return UTF8.encode(text).length;
}
function byteLengthOfJson(value: unknown): number {
    try {
        return byteLengthOf(JSON.stringify(value) ?? '');
    } catch {
        return 0;
    }
}

/** 每条消息正文最多带多少字；可用 `DIY2_OTEL_CONTENT_MAX_CHARS` 覆盖 */
const DEFAULT_MAX_CHARS = 4000;
/**
 * 一次请求正文的**总字节预算**（UTF-8），可用 `DIY2_OTEL_CONTENT_MAX_BYTES` 覆盖。
 *
 * 为什么必需：Logfire 按 record 计费、**单条超 5 KB 会收到提醒**，而一次 20 万 token 的
 * 请求原文有几百 KB —— 不设预算就是“默认开着悄悄花钱”。默认 8 KB 留了余量：
 * 中文正文约 2700 字、或英文约 8000 字。
 */
const DEFAULT_MAX_BYTES = 8 * 1024;
/** 一次请求最多带多少条消息（超了只留前 N 条 + 一条省略说明） */
const DEFAULT_MAX_MESSAGES = 60;
/** 预览（逐条摘要用）截断到多少字 */
const PREVIEW_CHARS = 80;

/**
 * 正文捕获的裁决结果。
 *
 * 三级优先（前一级给了就用它，后面的不看）：
 *   1. `DIY2_OTEL_CONTENT=1|0` —— 我们自己的强制开关（临时实验 / 排障）
 *   2. `OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT` —— **标准** semconv 开关（'true'/'false'）
 *   3. 按 `DIY_ENV` 推：development / test 缺省**开**，其余（含没设）缺省**关**
 *
 * 为什么缺省按环境而不是缺省开：正文里有用户原话与工具输出，外送是按 record 计费的
 * （Logfire 单条超 5 KB 会提醒），生产上默认开着等于悄悄花钱 + 悄悄外发。
 */
export interface ContentCapturePlan {
    readonly enabled: boolean;
    readonly maxChars: number;
    readonly maxMessages: number;
    /** 这次请求正文的总字节预算（input + output 各自用一份） */
    readonly maxBytes: number;
}

function parsePositive(raw: string | undefined): number | undefined {
    if (raw === undefined || raw.trim() === '') return undefined;
    const n = Number.parseInt(raw, 10);
    return Number.isFinite(n) && n > 0 ? n : undefined;
}

/** 'true'/'1'/'yes' → true；'false'/'0'/'no' → false；其余 → undefined（没表态） */
function parseBool(raw: string | undefined): boolean | undefined {
    if (raw === undefined) return undefined;
    const v = raw.trim().toLowerCase();
    if (v === '') return undefined;
    if (v === '1' || v === 'true' || v === 'yes' || v === 'on') return true;
    if (v === '0' || v === 'false' || v === 'no' || v === 'off') return false;
    return undefined;
}

/** 环境缺省：不是 production 就算开发态（与 `apps/diy2/server/config.ts` 的口径一致：没设 = production） */
function isDevLike(env: NodeJS.ProcessEnv): boolean {
    const mode = env['DIY_ENV'];
    return mode === 'development' || mode === 'test';
}

/**
 * **捕获**用的 plan：永远开（2026-12-10 用户裁）。
 *
 * 为什么拆成两个：原来一个 `DIY2_OTEL_CONTENT` 同时管「本地落盘」和「外送第三方」，
 * 于是生产上关掉外送 ⇒ 本地也拿不到正文 ⇒ 界面只能看 80 字 preview（「做不了逐行 diff」）。
 * 现在：**本地永远带正文**（数据不出本机，界面 / CLI 要能真的看文本），
 * **外送**仍由 `contentCapturePlanOf` 裁决 —— 外送侧在 `apps/diy2/server/content-policy.ts`
 * 按这个 plan 把正文属性剔掉，元数据（字节数 / 指纹 / 条数）照发。
 */
export function capturePlanOf(env: NodeJS.ProcessEnv = process.env): ContentCapturePlan {
    const { maxChars, maxMessages, maxBytes } = contentCapturePlanOf(env);
    return { enabled: true, maxChars, maxMessages, maxBytes };
}

export function contentCapturePlanOf(env: NodeJS.ProcessEnv = process.env): ContentCapturePlan {
    const maxChars = parsePositive(env['DIY2_OTEL_CONTENT_MAX_CHARS']) ?? DEFAULT_MAX_CHARS;
    const maxMessages = parsePositive(env['DIY2_OTEL_CONTENT_MAX_MESSAGES']) ?? DEFAULT_MAX_MESSAGES;
    const maxBytes = parsePositive(env['DIY2_OTEL_CONTENT_MAX_BYTES']) ?? DEFAULT_MAX_BYTES;
    const limits = { maxChars, maxMessages, maxBytes };
    const explicit = parseBool(env['DIY2_OTEL_CONTENT']);
    if (explicit !== undefined) return { enabled: explicit, ...limits };
    const standard = parseBool(env['OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT']);
    if (standard !== undefined) return { enabled: standard, ...limits };
    return { enabled: isDevLike(env), ...limits };
}

/** 三段之一的构成（**字节是 UTF-8 真字节**，不是 `.length`） */
export interface SegmentFacts {
    readonly bytes: number;
    /** 字符数（给人看「多少字」，与 bytes 并列，避免再次被当成同一回事） */
    readonly chars: number;
}

export interface SystemFacts extends SegmentFacts {
    /** 按 markdown 标题 / 加粗行切出来的小节数（定位「是哪一节变了」） */
    readonly chunks: number;
    /**
     * system 全文的短指纹（**永远从真实文本算**，与正文开关无关）。
     *
     * 曾经写成 `fingerprint(digest.systemText ?? '')` —— 内容关时 `systemText` 是 undefined，
     * 于是每条 span 的指纹都恒等于空串的 sha256（实测 `e3b0c44298fc`）：「system 变了没」
     * 恰好在唯一需要它的模式（只带元数据）下失灵。hash 不泄漏正文、开销可忽，没理由不总算。
     */
    readonly hash: string;
}

/** 一次请求的「构成」——不带正文，永远可以打（开关关着也有） */
export interface RequestComposition {
    readonly system: SystemFacts;
    /** `names` 会进 `diy2.request.tool_names`（挖了不用 = 白挖，46 房那边的缺陷就是这样留下的） */
    readonly tools: SegmentFacts & { readonly count: number; readonly names: readonly string[] };
    readonly messages: SegmentFacts & { readonly count: number };
    /** 三段之和（字节）：对账「上游报的 token 涨了，是哪里涨的」 */
    readonly totalBytes: number;
}

export interface RequestDigest {
    readonly composition: RequestComposition;
    /** semconv 形状的输入消息 JSON（开关关 = undefined）。直接当属性值用 */
    readonly inputMessages?: string | undefined;
    /** 打属性时用不上，但调试 / 测试要能看到原始段（只在开关开时才有） */
    readonly systemText?: string | undefined;
    /**
     * system 的**全文**，作为 span 属性直接用（受同一开关控）。
     *
     * 为什么单独一份：`requestAttributesOf` 只打了 system 的字节 / 节数 / 指纹 ——
     * 于是「这一轮的 system 到底是什么」在 span 上**根本没有**（u20 的验收里那句
     * 「system 全文」因此拿不到，实测才发现）。semconv 的标准键是
     * `gen_ai.system_instructions`，这里产出已按预算截好的串。
     */
    readonly systemInstructions?: string | undefined;
}

/** UTF-8 真字节 + 字符数（两个数一起给，免得再有人把 `.length` 当字节用） */
function measure(text: string): SegmentFacts {
    return { bytes: byteLengthOf(text), chars: text.length };
}

/** 任意值 → 文本（字符串原样，其余 JSON）；序列化不了就给空串（观测不许抛） */
function textOf(value: unknown): string {
    if (typeof value === 'string') return value;
    try {
        return JSON.stringify(value) ?? '';
    } catch {
        return '';
    }
}

/** 压成一行预览：空白归一 + 截断 */
function previewOf(value: unknown): string {
    const text = textOf(value).replace(/\s+/g, ' ').trim();
    return text.length <= PREVIEW_CHARS ? text : `${text.slice(0, PREVIEW_CHARS)}…`;
}

/** 短指纹（12 位）：判「这段变没变」比存两份全文便宜两个数量级 */
export function fingerprint(text: string): string {
    return sha256Hex(text).slice(0, 12);
}

/**
 * system 按**小节**切：system 是「产品约定 + persona + 上下文变量树 + 工具提示」拼的，
 * 每节几乎都以 `#` 标题或 `**加粗**` 独立行开头 —— 按行切能定位到「是 worktrees 那节变了」。
 */
export function chunkCountOfSystem(system: string): number {
    // 空串 = 没有 system，不是「一节空内容」（否则「这次没带 system」会看起来像「带了一节」）
    if (system.trim() === '') return 0;
    let count = 0;
    let open = false;
    for (const line of system.split('\n')) {
        // 只认后续真会出现的标题形状。`<!-- AGENTS.md: … -->` 这类链分隔注释**不算新节** ——
        // 它后面紧跟的 `# 标题` 才是；两边都数会把同一节算两遍。
        if (/^#{1,6}\s/.test(line) || /^\*\*[^*]{1,40}\*\*/.test(line) || !open) {
            count += 1;
            open = true;
        }
    }
    return count;
}

/**
 * 一条 wire 消息 → semconv 的 `{role, parts:[…]}`。
 *
 * ⚠️ 输入是 **OpenAI wire format**（`@ai-sdk/openai-compatible` 发出去的那个），
 * 不是 ai-sdk 的 `ModelMessage`。两者形状不同，按后者写会静默丢东西（实测过）：
 *   · 工具调用在 `message.tool_calls[]`（`{id, type:'function', function:{name, arguments}}`），
 *     工具输出在 `role:'tool'` 的 `content` **字符串**里 —— 不是 `parts[{type:'tool-call'}]`；
 *   · `assistant` 只调工具时 `content` 是 `null`（不是空串）—— 旧代码因此整条消息只剩 `parts: []`。
 */
function toSemconvMessage(message: unknown, maxChars: number): Record<string, unknown> | undefined {
    const m = message as {
        role?: unknown;
        content?: unknown;
        tool_calls?: unknown;
        reasoning_content?: unknown;
    } | null;
    if (m === null || typeof m !== 'object') return undefined;
    const role = typeof m.role === 'string' ? m.role : 'unknown';
    const parts: Record<string, unknown>[] = [];
    const raw = m.content;
    if (typeof raw === 'string') {
        // 空串 = 真的没内容（assistant 只调工具时是 null，不是 ''）
        if (raw !== '') parts.push({ type: 'text', content: clip(raw, maxChars) });
    } else if (Array.isArray(raw)) {
        // 兼容 ai-sdk 形状（multi-part content）：文本进正文，其余只留类型名
        for (const part of raw) {
            const p = part as { type?: unknown; text?: unknown } | null;
            if (p === null || typeof p !== 'object') continue;
            if (p.type === 'text' && typeof p.text === 'string') {
                parts.push({ type: 'text', content: clip(p.text, maxChars) });
            } else if (typeof p.type === 'string') {
                parts.push({ type: p.type });
            }
        }
    } else if (raw !== undefined && raw !== null) {
        parts.push({ type: 'text', content: clip(textOf(raw), maxChars) });
    }
    // 工具调用：**这是理解 agent 行为的关键**，丢了就只剩「它说了几句话」
    if (Array.isArray(m.tool_calls)) {
        for (const call of m.tool_calls) {
            const c = call as { id?: unknown; function?: { name?: unknown; arguments?: unknown } } | null;
            if (c === null || typeof c !== 'object') continue;
            const name = typeof c.function?.name === 'string' ? c.function.name : 'unknown';
            parts.push({
                type: 'tool_call',
                name,
                ...(typeof c.id === 'string' ? { id: c.id } : {}),
                arguments: clip(textOf(c.function?.arguments ?? ''), maxChars),
            });
        }
    }
    // 思维链：只在真带上时留（不是所有 provider 都回传）
    if (typeof m.reasoning_content === 'string' && m.reasoning_content !== '') {
        parts.push({ type: 'reasoning', content: clip(m.reasoning_content, maxChars) });
    }
    return { role, parts };
}

function clip(text: string, maxChars: number): string {
    if (text.length <= maxChars) return text;
    return `${text.slice(0, maxChars)}…(+${text.length - maxChars} chars)`;
}

/**
 * 请求体里挑出 system：顶层 `system` + messages 里所有 `role:'system'` 的**全部合并**。
 *
 * 旧实现是 `top ?? listSystem`（二选一），于是「两者同时存在」时列表里那段被剔出 hard
 * 统计却没进 system 段 —— 两处都没算，`diy2.request.bytes` 汇总直接失真（实测 system
 * 只报 12 字节、真实 192）。而「token 涨在哪一段」正是这些属性的唯一用途。
 */
function splitSystem(body: { system?: unknown; messages?: unknown }): {
    system: string | undefined;
    rest: readonly unknown[];
} {
    const list = Array.isArray(body.messages) ? body.messages : [];
    const fromList = list
        .filter((m) => (m as { role?: unknown } | null)?.role === 'system')
        .map((m) => textOf((m as { content?: unknown } | null)?.content))
        .filter((text) => text !== '');
    const top = typeof body.system === 'string' && body.system !== '' ? body.system : undefined;
    const all = [...(top === undefined ? [] : [top]), ...fromList];
    const system = all.length === 0 ? undefined : all.join('\n');
    // system 已经从 messages 里挑走 ⇒ 必须剔除，否则同一段算两遍（46 房这条做对了）
    const rest = list.filter((m) => (m as { role?: unknown } | null)?.role !== 'system');
    return { system, rest };
}

/**
 * 工具段的字节 / 个数 / 名字。
 *
 * 名字从 `function.name` 挖：`tool.name` 在 ai-sdk 请求体里恒空（46 房实测显示成 `[4]`）。
 * 名字会**进 span 属性**（`diy2.request.tool_names`）—— 否则「这次给了哪些工具」永远查不到，
 * 只能看到一个没有信息量的个数。
 */
function toolsFactsOf(tools: unknown): SegmentFacts & { count: number; names: string[] } {
    if (tools === undefined || tools === null) return { bytes: 0, chars: 0, count: 0, names: [] };
    const list = Array.isArray(tools) ? tools : [tools];
    const names: string[] = [];
    const serialized = textOf(tools);
    for (const [i, tool] of list.entries()) {
        const t = tool as { name?: unknown; function?: { name?: unknown } } | null;
        const name =
            typeof t?.function?.name === 'string'
                ? t.function.name
                : typeof t?.name === 'string'
                  ? t.name
                  : `[${String(i)}]`;
        names.push(name);
    }
    // 只量一次：旧实现为了挖名字多遍历了一遍又没把结果用上
    return { ...measure(serialized), count: list.length, names };
}

export interface RequestDigestInput {
    readonly system?: string | undefined;
    readonly messages: readonly unknown[];
    readonly tools?: unknown;
}

/**
 * 把「即将发出去的请求」算成一份摘要 + 可选的 semconv 正文。
 *
 * 调用点必须在**所有改写之后**（`ensureReasoningReplay` 会补 reasoning_content），
 * 否则记的是改写前的样子 —— 而那恰好不是上游收到的。
 */
export function digestRequest(input: RequestDigestInput, plan: ContentCapturePlan): RequestDigest {
    const systemText = input.system ?? '';
    const messagesText = textOf(input.messages);
    const tools = toolsFactsOf(input.tools);
    const totalBytes = byteLengthOf(systemText) + byteLengthOf(messagesText) + tools.bytes;

    const composition: RequestComposition = {
        system: { ...measure(systemText), chunks: chunkCountOfSystem(systemText), hash: fingerprint(systemText) },
        tools: { bytes: tools.bytes, chars: tools.chars, count: tools.count, names: tools.names },
        messages: { ...measure(messagesText), count: input.messages.length },
        totalBytes,
    };

    if (!plan.enabled) return { composition };

    const kept = input.messages.slice(0, plan.maxMessages);
    const semconv = kept
        .map((message) => toSemconvMessage(message, plan.maxChars))
        .filter((m): m is Record<string, unknown> => m !== undefined);
    if (input.messages.length > kept.length) {
        semconv.push({
            role: 'system',
            parts: [{ type: 'text', content: `…(+${String(input.messages.length - kept.length)} 条消息未带上)` }],
        });
    }
    // 总字节预算：**从最近的往老的留**（最近的消息才是“这次在聊什么”）。
    // 超了就把最老的那几条换成一条省略说明 —— 不做“按消息砍一半”，半个消息比没有更误导。
    const fitted = fitBudget(semconv, plan.maxBytes);
    return {
        composition,
        inputMessages: JSON.stringify(fitted),
        systemText,
        systemInstructions: fittedSystemOf(systemText, plan),
    };
}

/**
 * system 全文 → span 属性值：**共用正文那份字节预算的一半**，超了显式截断留痕。
 *
 * 为什么不吃满整份预算：system 与 messages 是同一份请求的两个部分；给 system 一半
 * 才能在「两边都不小」时都有额度。截断必须留痕（`…(+N chars)`），否则读的人会把
 * 截断后的文本当成上游真正收到的那份。
 */
function fittedSystemOf(systemText: string, plan: ContentCapturePlan): string | undefined {
    if (systemText.trim() === '') return undefined;
    const budget = Math.max(1024, Math.floor(plan.maxBytes / 2));
    const bytes = byteLengthOf(systemText);
    if (bytes <= budget) return systemText;
    // 按字节比例粗切，再用 clipToBytes 复验（它保证严格收敛，见函数头）
    const cut = Math.max(1, Math.floor((systemText.length * budget) / bytes));
    return clipToBytes(systemText.slice(0, cut), budget);
}

/**
 * 把消息列表压到字节预算内：从**末尾**往前收（最近的最重要），保住时间顺序。
 *
 * 为什么不能简单 `slice(-n)`：丢掉的那部分必须显式说出来 —— 否则读 span 的人
 * 会把「只有 3 条」当成「这次真的只发了 3 条」。
 *
 * 为什么**单条也要截**：旧实现在 `kept.length > 0` 之前无条件收下第一条，而第一条实际
 * 可能就 300KB（一次工具输出）—— 于是「预算 8KB」照样能打出 12KB 的 record。
 * 现在先给单条一份配额（预算 / 条数，至少留 1KB），再在配额内砍它自己。
 */
function fitBudget(messages: Record<string, unknown>[], maxBytes: number): Record<string, unknown>[] {
    if (messages.length === 0) return messages;
    if (bytesOfJson(messages) <= maxBytes) return messages;
    // 提示语也要占预算，所以先算出它、把剩下的才给消息（否则尾部的提示语会把总额推超）
    const notice = (n: number): Record<string, unknown> => ({
        role: 'system',
        parts: [{ type: 'text', content: `…(+${String(n)} 条较早消息因字节预算未带上)` }],
    });
    const reserved = bytesOfJson(notice(messages.length)) + 2; // +2 = 数组分隔逗号
    let available = maxBytes - reserved;
    if (available <= 0) return [notice(messages.length)];

    const kept: Record<string, unknown>[] = [];
    for (let i = messages.length - 1; i >= 0; i -= 1) {
        const one = messages[i]!;
        const size = bytesOfJson(one);
        if (size <= available) {
            kept.unshift(one);
            available -= size + 1; // +1 = 逗号
            continue;
        }
        // 这一条自己就装不下：**把它砍进去**再收工（最近的那条最要紧，宁可给残的）
        const forced = shrinkOne(one, available);
        if (bytesOfJson(forced) <= available) kept.unshift(forced);
        break;
    }
    const dropped = messages.length - kept.length;
    if (dropped > 0) kept.unshift(notice(dropped));
    return kept;
}

/**
 * 把一条消息砍到 `budget` 字节内：只砍 text / arguments 正文，保住结构（role / type / id）。
 *
 * 关键：**先算出「正文全空」时这条消息占多少字节（envelope），剩下的才均分给各段正文**。
 * 不这么算就会像旧版那样：perPart 是拍脑袋定的，比 envelope 还小 ⇒ 每次都把正文砍成空、
 * 总字节却一字节没降。
 */
function shrinkOne(message: Record<string, unknown>, budget: number): Record<string, unknown> {
    if (bytesOfJson(message) <= budget) return message;
    const parts = Array.isArray(message['parts']) ? (message['parts'] as Record<string, unknown>[]) : [];
    if (parts.length === 0) return message;
    // 空壳：所有正文清空后的体积 = 不能再少的开销
    const empty = {
        ...message,
        parts: parts.map((part) => {
            const out: Record<string, unknown> = { ...part };
            for (const key of ['content', 'arguments'] as const) if (typeof out[key] === 'string') out[key] = '';
            return out;
        }),
    };
    const envelope = bytesOfJson(empty);
    // 连空壳都放不下 ⇒ 只能原样返回（调用方会因为超预算而不收它）
    if (envelope >= budget) return message;
    const perSlot = Math.floor((budget - envelope) / parts.length);
    if (perSlot <= 0) return empty;
    const shrunk = (empty['parts'] as Record<string, unknown>[]).map((part, index) => {
        const original = parts[index]!;
        const out: Record<string, unknown> = { ...part };
        for (const key of ['content', 'arguments'] as const) {
            const value = original[key];
            if (typeof value !== 'string' || value === '') continue;
            out[key] = clipToBytes(value, perSlot);
        }
        return out;
    });
    return { ...message, parts: shrunk };
}

function bytesOfJson(value: unknown): number {
    try {
        return byteLengthOfJson(value);
    } catch {
        return 0;
    }
}

/** 从 **fetch 层拿到的原始请求体** 算摘要（客户端不一定把 system 放顶层，两种都兜住） */
export function digestRequestBody(body: unknown, plan: ContentCapturePlan): RequestDigest | undefined {
    if (typeof body !== 'object' || body === null) return undefined;
    const typed = body as { system?: unknown; messages?: unknown; tools?: unknown };
    if (!Array.isArray(typed.messages) && typed.system === undefined) return undefined;
    const { system, rest } = splitSystem(typed);
    return digestRequest({ ...(system === undefined ? {} : { system }), messages: rest, tools: typed.tools }, plan);
}

/**
 * 截断后缀：`…(+N chars)`。**只此一处生成**，因为它的字节数必须先减掉再算正文预算。
 *
 * 为什么单独抽出来：原来的写法是把后缀拼进 content 再判超没超 —— 而决定「拼多长正文」的
 * 那一步并不知道后缀自己占多少字节，于是当后缀本身已经超预算时（`maxBytes` 小、或后缀里的
 * 数字位数大），缩完还是超、下一轮接着缩还是超，**永不收敛**。
 */
function truncSuffix(chars: number): string {
    return `…(+${String(chars)} chars)`;
}

/**
 * 按字节预算截断正文。**保证 O(1) 收敛**：先扣掉后缀的字节，再按剩余预算切。
 *
 * 三条纪律（对应一次真实的死循环事故，2026-12-06）：
 *   1. 后缀的字节**先扣**，不让它参与每轮的「缩多少」计算；
 *   2. 后缀里的数字会变长（9 → 10 位），所以切完之后要**复验**，不够再减；
 *   3. 退出条件不看「减少的量」，看**字节数单调下降** —— 只要这一轮没变小就必须停，
 *      否则任何算错的比例都会变成 CPU 空转（实测原实现能转到几千万轮）。
 */
function clipToBytes(text: string, budget: number): string {
    // 先按字数砍：中文一字 3 字节，这一步便宜且能砍掉绝大多数
    let kept = text.length;
    for (;;) {
        const suffix = truncSuffix(text.length - kept);
        const available = budget - byteLengthOf(suffix);
        // 连后缀都放不下 ⇒ 一个字也不带（宁缺勿超：span 属性超预算是要花钱的）
        if (available <= 0) return '';
        const head = text.slice(0, kept);
        const headBytes = byteLengthOf(head);
        if (headBytes <= available) return kept === text.length ? text : `${head}${suffix}`;
        // 按字节比例缩，但**至少减 1 个字** ⇒ `kept` 严格递减 ⇒ 循环一定退出
        // （原来的 bug 就是没有这条不变量：缩完长度不变，于是永远在原地转）
        const next = Math.min(kept - 1, Math.max(0, Math.floor((kept * available) / headBytes)));
        if (next <= 0) return '';
        kept = next;
    }
}

/**
 * semconv 的**输出**消息：一条 assistant 消息（+ finish_reason）。
 *
 * 形状按 semconv：`[{role:'assistant', parts:[{type:'text',content}], finish_reason}]`。
 * 正文同时受**字上限**与**字节预算**管（中文一字 3 字节，只卡字数会超预算）。
 */
export function outputMessagesOf(
    text: string,
    finishReason: string | undefined,
    plan: ContentCapturePlan,
): string | undefined {
    if (!plan.enabled) return undefined;
    if (text === '') return undefined;
    // 先按字数砍，再按字节卡：两者取严，谁先卡住算谁
    const clipped = clip(text, plan.maxChars);
    // overhead 必须把 `finish_reason` 也算进去：以前只量了空壳消息，于是每次都超几十字节
    const extra = finishReason === undefined ? {} : { finish_reason: finishReason };
    const overhead = bytesOfJson([{ role: 'assistant', parts: [{ type: 'text', content: '' }], ...extra }]);
    const budget = Math.max(0, plan.maxBytes - overhead);
    const content = clipToBytes(clipped, budget);
    if (content === '') return undefined;
    return JSON.stringify([
        {
            role: 'assistant',
            parts: [{ type: 'text', content }],
            ...extra,
        },
    ]);
}

/** 逐条预览（给「这一步喂了什么」的人读摘要；不进 span，只给测试 / 将来复用） */
function _previewsOf(messages: readonly unknown[]): { role: string; preview: string; hash: string }[] {
    return messages.map((message) => {
        const m = message as { role?: unknown; content?: unknown } | null;
        const text = textOf(m?.content ?? message);
        return {
            role: typeof m?.role === 'string' ? m.role : 'unknown',
            preview: previewOf(m?.content ?? message),
            hash: fingerprint(text),
        };
    });
}

/**
 * 请求侧要打到 span 上的属性：**构成永远有，正文看开关**。
 *
 * 为什么分成两组：构成（字节 / 计数 / 指纹）是元数据，不敏感、不吃额度，开关关着也该有；
 * 正文（`gen_ai.input.messages`）是敏感数据，开关关着就不能出现 —— 这样「关了没有」能用
 * 「同名键在不在」直接判，不用猜。
 */
export function requestAttributesOf(digest: RequestDigest): Record<string, string | number> {
    const { composition } = digest;
    const out: Record<string, string | number> = {
        // 三段构成：字节一律是 UTF-8 真字节（不是 .length）
        'diy2.request.bytes': composition.totalBytes,
        'diy2.request.system_bytes': composition.system.bytes,
        'diy2.request.system_chunks': composition.system.chunks,
        // system 指纹：判「system 变了没」不用存两份全文，比字节数敏感得多
        // （取自 composition —— 它在内容关时也有；旧写法读 `digest.systemText`，于是内容关时
        //  永远等于空串 hash，整条属性形同虚设）
        'diy2.request.system_hash': composition.system.hash,
        'diy2.request.tools_bytes': composition.tools.bytes,
        'diy2.request.tools_count': composition.tools.count,
        'diy2.request.messages_bytes': composition.messages.bytes,
        'diy2.request.messages_count': composition.messages.count,
    };
    // 工具名：只有个数的话「这次给了哪些工具」永远查不到（旧实现挖了名字又丢掉）
    if (composition.tools.names.length > 0) {
        out['diy2.request.tool_names'] = composition.tools.names.join(',');
    }
    if (digest.inputMessages !== undefined) {
        // semconv 标准键：AI 面板（Logfire / Phoenix / Langfuse）靠它显示「模型收到了什么」
        out['gen_ai.input.messages'] = digest.inputMessages;
    }
    if (digest.systemInstructions !== undefined) {
        // system 全文（semconv 标准键）。以前只打了字节与指纹 —— 于是「这一轮的 system
        // 到底是什么」在 span 上根本查不到（`diy2 traces inspect` 的 system 字段因此一直是空）
        out['gen_ai.system_instructions'] = digest.systemInstructions;
    }
    return out;
}

/** 输出侧要打到 span 上的属性（开关关 = 空对象，一个键都不出现） */
export function outputAttributesOf(
    text: string,
    finishReason: string | undefined,
    plan: ContentCapturePlan,
): Record<string, string> {
    const messages = outputMessagesOf(text, finishReason, plan);
    if (messages === undefined) return {};
    return { 'gen_ai.output.messages': messages };
}
