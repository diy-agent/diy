// strategies/models/deepseek/pricing.ts —— DeepSeek 的峰谷计价（**模型族策略**）
//
// 依据（2026-11-28 对照官方价页确认）：
//   「Off-peak rates are half of the peak rates. Peak hours are 01:00 - 04:00 and
//     06:00 - 10:00 UTC, Monday through Friday, excluding Chinese public holidays.
//     All other hours are off-peak, including weekends and Chinese public holidays in full.」
//
// 也就是说：
//   · models.dev 收录的是 **off-peak（谷价）**，这是唯一的价格来源；
//   · 峰时段 = 谷价 × 2（不是另一套价目，别把峰价抄进配置文件）；
//   · 峰段判定按 **UTC**：01:00–04:00 与 06:00–10:00，周一至周五，且不是中国法定假日。
//
// 假日数据：**运行时读 `chinese-days`**（2026-11-30 裁），不再生成随仓库走的产物 ——
// 排班每年更新，产物的价值就是要有人记得重跑；现查至少不会比包内数据更旧。
// 只吃「法定假日」，不吃调休补班：官方口径是 Monday through Friday，补班的周六仍是 off-peak。

// 默认导入，**不要写 `import { isHoliday }`**：它是 UMD/CJS 包，Node 的 ESM 静态分析认不出
// 命名导出（2026-11-30 实测：直接跑 dev 报 "does not provide an export named 'isHoliday'"，
// 而 vitest 因为走 vite 的 interop 反而看不出这个问题）。
import chineseDays from 'chinese-days';

import type { ModelPricingStrategy, PricingMultiplier } from '../types.js';

/** 峰段（UTC 分钟，闭开区间 `[start, end)`） */
const PEAK_MINUTES: readonly { readonly start: number; readonly end: number }[] = [
    { start: 1 * 60, end: 4 * 60 },
    { start: 6 * 60, end: 10 * 60 },
];

/**
 * 这一时刻是不是峰段。
 *
 * 顺序有意：周末 → 假日 → 时段。周末先判掉（官方口径 Mon–Fri），顺带绕开
 * `isHoliday` 把周末也算假日的语义差异；`isHoliday` 只用来认**法定假日**。
 *
 * 数据覆盖之外的日期：`isHoliday` 返回 false（不猜），只按工作日 + 时段判 ——
 * 宁可把未来的假日按峰价算（多算可解释），也不要拿一份过期的假日表静默少算。
 */
function isPeak(at: Date): boolean {
    const day = at.getUTCDay();
    if (day === 0 || day === 6) return false;
    if (chineseDays.isHoliday(at)) return false;
    const minutes = at.getUTCHours() * 60 + at.getUTCMinutes();
    return PEAK_MINUTES.some((window) => minutes >= window.start && minutes < window.end);
}

/** DeepSeek 模型族：按 model id 认（`deepseek-v4-flash` / `deepseek/deepseek-v4-pro` 都算） */
export const deepseekPricing: ModelPricingStrategy = {
    name: 'deepseek-peak',
    matches: ({ modelId }) => modelId.toLowerCase().includes('deepseek'),
    multiplierAt: (at): PricingMultiplier =>
        isPeak(at) ? { factor: 2, label: 'peak' } : { factor: 1, label: 'off-peak' },
};

/** 判峰谷的纯函数口径（测试与「这个时刻算峰吗」的排查口） */
export { isPeak };
