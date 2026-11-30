// index.ts — 测试用 LLM 的全部出口
//
// 三个方向：
//   装配真模型  →  testLlm() / testLlmConfig()（只认 DIY_TEST_LLM_*，不读数据根）
//   回放录制流  →  replay(parts)（跳过 HTTP 层，语法级回放）
//   造 HTTP 故障 →  scenario + createFaultFetch()（首包静默 / 断流 / EPIPE / 429 / 空响应）
//                  —— 与 dev 仓的手工代理**共用同一份场景契约**，两边不许各写一份

export { testLlm, testLlmConfig, missingEnvText, type TestLlmConfig } from './env.js';
export { replay, type Replay } from './replay.js';
export {
    ScenarioRunner,
    describeFault,
    describeScenario,
    matchesScenario,
    parseDuration,
    parseFault,
    type FaultAction,
    type RequestContext,
    type Scenario,
    type ScenarioBudget,
    type ScenarioMatch,
} from './scenario.js';
export { createFaultFetch, type FaultFetch, type FaultFetchOptions } from './fault-fetch.js';
