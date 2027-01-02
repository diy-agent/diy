// raw.ts — 配置层 / 来源层的**宽松原始形状**（配置是人在编辑的 YAML / JSON：不认识就报错，缺字段给缺省）。
//
// 拆出来是为了让 catalog.ts（读投影）与 sources.ts（多来源加载 + 校验）共用同一份口径，
// 又不互相 import 成环。

/** 配置层（`<modelHome>/config.yaml`）里一个账号：key 在 `data.value`，身份在 `account_id` */
export interface RawAccount {
    readonly type?: string;
    readonly name?: string;
    readonly account_id?: string;
    readonly data?: { readonly value?: string };
}

export interface RawFilter {
    readonly include?: readonly string[];
    readonly exclude?: readonly string[];
}

/** 四档基础单价（models.dev 的 snake_case 形态） */
export interface RawRates {
    readonly input?: number;
    readonly output?: number;
    readonly cache_read?: number;
    readonly cache_write?: number;
}

/**
 * models.dev `cost` 的完整形态（实测 9 个键，见 types.ts 的字段对照）。
 *
 * 只解析我们知道含义的键；`tier.type` 目前只有 `context` 一种，其他类型直接丢
 * （宁可少一个价，也不要按错的档位收钱）。
 */
export interface RawCost extends RawRates {
    readonly tiers?: readonly (RawRates & { readonly tier?: { readonly type?: string; readonly size?: number } })[];
    readonly context_over_200k?: RawRates;
    readonly input_audio?: number;
    readonly output_audio?: number;
    readonly reasoning?: number;
}

/** config.yaml 的 `models.<modelId>` 覆盖（也可以当来源里一个模型的规格读：两者同名字段同义） */
export interface RawModelOverride {
    readonly name?: string;
    readonly limit?: { readonly context?: number; readonly output?: number };
    readonly cost?: RawCost;
    readonly reasoning_options?: readonly RawReasoningOption[];
    /** 能力覆盖（与 spec 层同名字段；缺省 = 不覆盖） */
    readonly attachment?: boolean;
    readonly reasoning?: boolean;
    readonly tool_call?: boolean;
    readonly structured_output?: boolean;
    readonly temperature?: boolean;
    readonly open_weights?: boolean;
    readonly release_date?: string;
    readonly last_updated?: string;
    readonly modalities?: { readonly input?: readonly string[]; readonly output?: readonly string[] };
}

/** config.yaml 里一个 provider 段：账号 / 模型开关 / 模型覆盖 */
export interface RawProviderConfig {
    readonly accounts?: readonly RawAccount[];
    readonly filter?: RawFilter;
    readonly models?: Readonly<Record<string, RawModelOverride>>;
}

/** config.yaml 顶层 `sources` 数组的一项（可覆盖内置来源，或新增一个导入来源） */
export interface RawSourceEntry {
    readonly id?: string;
    readonly url?: string;
    readonly file?: string;
    readonly enabled?: boolean;
}

/** config.yaml 顶层（旧 `model.yaml` 同一形状 + `sources`） */
export interface RawConfig {
    readonly stdProviders?: Readonly<Record<string, RawProviderConfig>>;
    readonly customProviders?: Readonly<Record<string, RawProviderConfig>>;
    readonly sources?: readonly RawSourceEntry[];
    readonly defaultModel?: string;
    readonly visionModel?: string;
}

/** models.dev 的 reasoning_options 一项：只有 type=effort 且带 values 才归一成候选档位 */
export interface RawReasoningOption {
    readonly type?: string;
    readonly values?: readonly string[];
}

/** 来源（models.dev 格式）里一个模型的规格 */
export interface RawSpecModel {
    readonly name?: string;
    readonly limit?: { readonly context?: number; readonly output?: number };
    readonly cost?: RawCost;
    readonly reasoning_options?: readonly RawReasoningOption[];
    /** 能力标记（models.dev 同名字段；缺省 = 上游没声明，不等于「不支持」） */
    readonly attachment?: boolean;
    readonly reasoning?: boolean;
    readonly tool_call?: boolean;
    readonly structured_output?: boolean;
    readonly temperature?: boolean;
    readonly open_weights?: boolean;
    readonly release_date?: string;
    readonly last_updated?: string;
    readonly modalities?: { readonly input?: readonly string[]; readonly output?: readonly string[] };
}

/** 来源（models.dev 格式）里一个 provider 的规格 */
export interface RawSpecProvider {
    readonly id?: string;
    readonly name?: string;
    readonly npm?: string;
    readonly api?: string;
    /** spec 声明的环境变量名（models.dev 的 `env`；填 key 时给人看） */
    readonly env?: readonly string[];
    readonly doc?: string;
    readonly models?: Readonly<Record<string, RawSpecModel>>;
}
