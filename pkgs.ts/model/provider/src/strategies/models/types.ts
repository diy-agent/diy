// strategies/models/types.ts —— 模型族策略接口（计价 / 行为差异）
//
// 与 provider 策略（`../types.ts`，按 **host** 认领的网关协议差异）分家：
//   · provider 策略：这个端点怎么说话（header / 请求字段 / 多段 tool 内容）；
//   · 模型策略：这个模型怎么算钱、怎么回放（如 DeepSeek 峰谷翻倍、reasoning_content 补空串）。
//
// 为什么计价要策略化：models.dev 收录的是**谷价**（唯一价格真源），峰时段翻倍是上游模型族
// 自己的规则 —— 把峰价抄进 providers.custom.yaml 就是第二份价目，改一处漏一处。

/** 计费倍率：1 = 按 models.dev 原价；2 = 峰价翻倍 */
export interface PricingMultiplier {
    /** 倍数（乘在价目算出的金额上） */
    readonly factor: number;
    /** 给人看的口径（`peak` / `off-peak`）；不知道就不填 */
    readonly label?: string;
}

/** 一条模型计价策略（纯函数：不读环境、不碰文件、不发请求） */
export interface ModelPricingStrategy {
    /** 策略名（调试 / 测试用，不是 provider 名） */
    readonly name: string;
    /** 认领判据：只看模型身份（不按 provider 名分支） */
    matches(model: { readonly providerId?: string; readonly modelId: string }): boolean;
    /** 该时刻的倍率；调用方缺省给「现在」 */
    multiplierAt(at: Date): PricingMultiplier;
}
