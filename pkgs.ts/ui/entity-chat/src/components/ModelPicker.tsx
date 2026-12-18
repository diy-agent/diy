// ModelPicker —— 房间 / 设置的模型选择（entity-chat 适配层）。
//
// UI 已抽进 @diy-agent/agent-ui-shadcn 的 ModelPicker（provider → account → model 三段）；
// 这里只负责把 diy2 的模型目录（useProviders / useDefaultModelKey）拍平成通用选项。

import * as React from 'react';

import type { AgentModelOption } from '@diy-agent/agent-ui';
import { ModelPicker as AgentModelPicker } from '@diy-agent/agent-ui-shadcn';

import { useDefaultModelKey, useProviders } from '../store';

export function ModelPicker({ value, onChange }: { value: string; onChange: (key: string) => void }) {
    const providers = useProviders();
    const defaultKey = useDefaultModelKey();
    const models = React.useMemo<AgentModelOption[]>(() => {
        const out: AgentModelOption[] = [];
        for (const provider of providers) {
            for (const account of provider.accounts) {
                for (const model of provider.models) {
                    out.push({
                        modelKey: `${account.name}@${provider.id}/${model.id}`,
                        provider: provider.id,
                        providerName: provider.name,
                        account: account.name,
                        accountConfigured: account.configured,
                        model: model.id,
                        label: `${model.name}${model.input?.includes('image') === true ? ' 🖼' : ''}`,
                    });
                }
            }
        }
        return out;
    }, [providers]);

    if (providers.length === 0) {
        return <p className="text-xs text-muted-foreground">模型目录还没加载（看 model.yaml 能不能读到）</p>;
    }
    const inherited = value.trim() === '';
    return (
        <AgentModelPicker
            models={models}
            value={inherited ? defaultKey : value}
            onChange={onChange}
        />
    );
}
