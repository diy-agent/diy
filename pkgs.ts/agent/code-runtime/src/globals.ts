// globals.ts —— 注入给模型代码的**那套东西**（策略化里的另一个不变面）。
//
// 三条规矩（每条都对应一个真坑）：
//   1. **键集合固定、每个键可描述**：只放函数 / RPC client / JSON-able 值。
//      塞一个"只有本进程才有的活对象" = 明天换子进程就崩。
//   2. **realm 内置显式给**：`vm` 的 context 是独立 realm，`JSON` / `Date` / `Promise`
//      都不是主进程那个 —— 不显式注入会在 `instanceof` 与 `JSON.stringify` 上出诡异结果。
//   3. **不给 process / require / 网络逃逸口之外的东西**：这一层是"防误用"，不是安全边界。
//
// 这里**不 import 任何 diy 包**（除了类型）：引擎要能在任何进程里装配，
// `apiHelp` 清单由调用方生成后传进来（它那边才知道 api 树长什么样）。

/** 一个入参字段的摘要（详情视图用；全量清单只带签名，不带字段表） */
export interface ApiHelpField {
    readonly name: string;
    /** TS 风格的短类型名：`string` / `number` / `'a'|'b'` / `T[]` / `{…}` */
    readonly type: string;
    readonly required: boolean;
    /** 取自 zod `.describe()`；没写就是空串（提示协议层补） */
    readonly desc: string;
    /** 子字段（只有详情视图填，一层）：对象参数才需要 —— `{…}` 光写三个点说不清要传什么 */
    readonly children?: readonly ApiHelpField[];
}

/** 一条可调 RPC 的物化描述：`api` 是 Proxy（不可枚举），检索只能靠这份清单 */
export interface ApiHelpItem {
    /** 方法全名（`diy2.bots.update`） */
    readonly path: string;
    /** 一行说明（取自契约的 `desc`，没有就没有） */
    readonly desc?: string;
    /** `unary` / `server` / `client` / `bidi` */
    readonly mode: string;
    /**
     * 入参签名，**对象字面量**形式：`{ id: string, text?: string }`；无参数 = `{}`。
     *
     * 为什么必须有：模型只能翻这份清单知道「要传什么」—— 从前只有 path+desc，
     * 实测 52 个方法 10 道题只有 5/20 写对，错的全是「缺 id」。
     * 为什么必须带花括号：写成参数列表会被模型当**位置参数**调
     * （`api.chat.post('chat-x','hello','bot-abc')` → zod `expected object`）。
     */
    readonly sig?: string;
    /** 返回形状摘要（`any（无约束）` 或类型）；`unknown` 不得落成 `object` */
    readonly ret?: string;
    /** 入参字段表 —— 只在 `apiHelp('某方法')` 的详情视图里渲染 */
    readonly params?: readonly ApiHelpField[];
    /** 该域的一句话用途（`apiHelpOf({ groupDescOf })` 给的；`vars.api` 的域摘要用它） */
    readonly groupDesc?: string;
}

export interface GlobalsOptions {
    /** 强类型 RPC 调用端（`createTypedClient` 的产物）—— 业务唯一入口 */
    readonly api: unknown;
    /** `api` 的物化清单；不给 = 模型拿不到 `apiHelp`（api 对它就是黑盒） */
    readonly apiHelp?: readonly ApiHelpItem[] | undefined;
    /** 取消信号：`sleep` 与工具层都靠它收 */
    readonly signal?: AbortSignal | undefined;
    /** 业务方追加（键必须满足上面规矩 1） */
    readonly extra?: Readonly<Record<string, unknown>> | undefined;
}

/** 受 `signal` 约束的睡眠：模型要等就用它，别裸写 `setTimeout` 等长活 */
function makeSleep(signal: AbortSignal | undefined): (ms: number) => Promise<void> {
    return (ms: number) =>
        new Promise<void>((resolve, reject) => {
            if (signal?.aborted === true) {
                reject(new Error('aborted'));
                return;
            }
            const onAbort = (): void => {
                clearTimeout(timer);
                reject(new Error('aborted'));
            };
            const timer = setTimeout(() => {
                signal?.removeEventListener('abort', onAbort);
                resolve();
            }, ms);
            // 必须 unref：这个 timer 用的是**主进程的** setTimeout（不在引擎那本账上），
            // 模型写 `sleep(3600_000)` 然后 run 超时收场，没 unref 的话它会挂着一小时。
            timer.unref?.();
            signal?.addEventListener('abort', onAbort, { once: true });
        });
}

/**
 * 装配注入物。
 *
 * 返回值直接喂给 `CodeRuntime.run({ globals })` —— 引擎会在这之上覆盖 `console`。
 */
export function makeGlobals(opts: GlobalsOptions): Record<string, unknown> {
    const globals: Record<string, unknown> = {
        api: opts.api,
        sleep: makeSleep(opts.signal),
        now: (): number => Date.now(),
        clone: <T>(value: T): T => structuredClone(value),
        // realm 内置：vm 的 context 不会自动带这些
        JSON,
        Math,
        Date,
        TextEncoder,
        TextDecoder,
        URL,
        URLSearchParams,
        fetch,
        ...opts.extra,
    };
    if (opts.apiHelp !== undefined) {
        // 函数而不是数组：清单可能是懒生成的（api 树在启动后才齐），也避免同一份对象被改。
        // 带一个选择参数：不传 = 全量签名行；传域（`chat`）= 只那个域；传全路径（`chat.wait`）= 详情。
        globals['apiHelp'] = (sel?: string): string => formatApiHelp(opts.apiHelp ?? [], sel);
    }
    if (opts.signal !== undefined) globals['signal'] = opts.signal;
    return globals;
}

/**
 * 签名括号：`{ id: string }`。空串 / 缺省都归一成 `{}` —— 无参的正常产出就是 `'{}'`，
 * 别让「手写 items 传空串」渲染出没有花括号的 `list()`（那会诱导模型写位置参数）。
 */
function argsOf(item: ApiHelpItem): string {
    const sig = item.sig ?? '';
    return `(${sig === '' ? '{}' : sig})`;
}

/** 域 = path 的第一段（`chat.wait` → `chat`）；没有点 = 顶层方法，返回空串 */
function groupOf(path: string): string {
    const dot = path.indexOf('.');
    return dot === -1 ? '' : path.slice(0, dot);
}

/** 清单按域分组渲染：`域名:` + `name(签名)  — 说明` */
function renderLines(items: readonly ApiHelpItem[]): string {
    // 按域分组：52 条逐行写全路径会把域名重复 52 遍，模型扫一遍全是 `chat.chat`、`chat.cancel`、
    // `chat.wait` 开头的噪声；分组后「这个域有什么」一眼看得清，一行也短了。
    const groups = new Map<string, ApiHelpItem[]>();
    for (const item of items) {
        const group = groupOf(item.path);
        const list = groups.get(group);
        if (list === undefined) groups.set(group, [item]);
        else list.push(item);
    }
    const lines: string[] = [];
    for (const [group, list] of groups) {
        if (group !== '') lines.push(`${group}:`);
        for (const item of list) {
            const name = group === '' ? item.path : item.path.slice(group.length + 1);
            const args = argsOf(item);
            const mode = item.mode === 'unary' ? '' : ` (${item.mode})`;
            lines.push(`  ${name}${args}${mode}${item.desc === undefined ? '' : `  — ${item.desc}`}`);
        }
    }
    return lines.join('\n');
}

/** 对象参数的子字段行（详情视图，一层）；超过 8 个就不再列 —— 再往下列是在背 schema */
function renderChildFields(children: readonly ApiHelpField[], indent: number): string[] {
    const shown = children.slice(0, 8);
    const labels = shown.map((c) => `${c.name}${c.required ? '' : '?'}`);
    const nameWidth = Math.max(...labels.map((l) => l.length));
    const typeWidth = Math.max(...shown.map((c) => c.type.length));
    const pad = ' '.repeat(indent);
    const out = shown.map((c, i) =>
        `${pad}${labels[i]!.padEnd(nameWidth)}  ${c.type.padEnd(typeWidth)}${c.desc === '' ? '' : `  ${c.desc}`}`.trimEnd(),
    );
    if (children.length > shown.length) out.push(`${pad}…（还有 ${children.length - shown.length} 个字段）`);
    return out;
}

/** 单个方法的详情：签名 + 每个参数一行（含 zod `.describe()` 的说明）+ 返回形状 */
function renderDetail(item: ApiHelpItem): string {
    const lines: string[] = [`${item.path}${argsOf(item)}`];
    const mode = item.mode === 'unary' ? '' : `    模式: ${item.mode}`;
    if (mode !== '') lines.push(mode);
    if (item.desc !== undefined) lines.push(`  ${item.desc}`);
    const params = item.params ?? [];
    if (params.length === 0) {
        lines.push('  参数: 无');
    } else {
        lines.push('  参数:');
        const labelled = params.map((p) => ({ ...p, label: `${p.name}${p.required ? '' : '?'}` }));
        const nameWidth = Math.max(...labelled.map((p) => p.label.length));
        const typeWidth = Math.max(...labelled.map((p) => p.type.length));
        for (const p of labelled) {
            // 说明为空不占位（空说明 = 协议层还没写 `.describe()`，不编）
            lines.push(
                `    ${p.label.padEnd(nameWidth)}  ${p.type.padEnd(typeWidth)}${p.desc === '' ? '' : `  ${p.desc}`}`.trimEnd(),
            );
            const children = p.children ?? [];
            if (children.length > 0) lines.push(...renderChildFields(children, nameWidth + 4));
        }
    }
    if (item.ret !== undefined) lines.push(`  返回: ${item.ret}`);
    return lines.join('\n');
}

/**
 * 把清单渲染成给模型看的文本，三种视图：
 *
 *   formatApiHelp(items)               全量：`域名:` + `name(签名)  — 说明`（52 个方法 ≈ 4.5 KB）
 *   formatApiHelp(items, 'chat')       一个域：同上，只是过滤（模型常只想知道这个域有什么）
 *   formatApiHelp(items, 'chat.wait')  单个方法：签名 + 每个参数一行 + 返回形状
 *
 * 为什么全量不逐参数展开：实测 52 个方法 4887 B 的签名行就能让两个模型各 20/20；
 * 展开字段说明涨到 5695 B而正确率不变（说明的价值只在参数名有歧义时才体现）。
 */
export function formatApiHelp(items: readonly ApiHelpItem[], sel?: string): string {
    if (items.length === 0) return '（这个会话没有挂任何 RPC）';
    const needle = (sel ?? '').trim();
    if (needle !== '') {
        const exact = items.find((item) => item.path === needle);
        if (exact !== undefined) return renderDetail(exact);
    }
    const list =
        needle === ''
            ? items
            : items.filter((item) => item.path === needle || item.path.startsWith(`${needle}.`));
    if (list.length === 0) {
        const groups = [...new Set(items.map((item) => groupOf(item.path)).filter((g) => g !== ''))].sort();
        return `没有 ${needle} 这个域/方法。可用域：${groups.join(' / ')}（全部方法用 apiHelp()）`;
    }
    return renderLines(list);
}
