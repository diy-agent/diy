// models.ts —— 模型目录（宿主可选注入的 AgentModelOption[]）：从 model.yaml 目录派生。
//
// 纯适配：不读 diy2 域、不碰数据库；只把 `@diy-agent/model-runtime` 的目录视图拍平成
// 扁平选项（ModelPicker 再按 provider/account 分组）。

import { modelProviders } from '@diy-agent/model-runtime';

import type { AgentModelOption } from '@diy-agent/agent-protocol';

/** 当前数据根（model.yaml）里的可用模型 → 扁平 AgentModelOption[] */
export function modelOptionsOf(env: NodeJS.ProcessEnv = process.env): AgentModelOption[] {
    const options: AgentModelOption[] = [];
    for (const provider of modelProviders(env)) {
        for (const account of provider.accounts) {
            for (const model of provider.models) {
                if (model.enabled === false) continue;
                options.push({
                    modelKey: `${account.name}@${provider.id}/${model.id}`,
                    provider: provider.id,
                    providerName: provider.name,
                    account: account.name,
                    accountConfigured: account.configured,
                    model: model.id,
                    label: model.name,
                    ...(model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow }),
                    ...(model.reasoning === undefined
                        ? {}
                        : {
                              efforts: model.reasoning.efforts,
                              defaultEffort: model.reasoning.defaultEffort,
                          }),
                });
            }
        }
    }
    return options;
}
