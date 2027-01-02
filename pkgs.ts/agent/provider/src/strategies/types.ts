// strategies/types.ts — provider 策略接口（##491）
//
// 一句话：**某个 provider 的私有约定（网关强制 header），写在它自己的策略文件里，
// 不写在应用层，也不写成「按 provider 名分支」的 if / switch**。
//
// 2026-12-07 收窄：
//   · 只按 **provider id** 查表，不再按 host 匹配；
//   · 只保留 `transformHeaders`（opencode 的 `x-opencode-session` 是网关强制要求）；
//   · `transformBody` / `multiPartToolContent` 已删 —— 它们是模型/网关能力位，
//     没有 models.dev 数据支撑，属于配置面过度设计。
//
// 两条硬边界：
//   ① 只做**已验证**的差异：没实测过的字段不发；
//   ② 纯函数：不读环境变量、不碰文件、不发请求。

/** 策略执行上下文：调用方算好传进来，策略自己**不推算** */
export interface StrategyContext {
    /** 会话 id；缺席 = 没有会话概念（需要它的变换整体跳过） */
    readonly sessionId?: string;
}

/**
 * 一个 provider 的策略。
 *
 * 加新 provider = **新增一个文件** + 在 `providers/index.ts` 的注册表里加一行；
 * 不许在策略里按 provider 名分支（if / switch 都不行）。
 */
export interface ProviderStrategy {
    /** 策略名（日志 / 调试用；不是 provider 名，也不参与匹配） */
    readonly name: string;
    /** 请求头变换（**不改原对象**；返回新对象；不改 = 不实现） */
    transformHeaders?(headers: Record<string, string>, ctx: StrategyContext): Record<string, string>;
}
