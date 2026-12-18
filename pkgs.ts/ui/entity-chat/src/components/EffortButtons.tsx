// EffortButtons —— 推理强度选项（entity-chat 适配层）。
//
// UI 已抽进 @diy-agent/agent-ui-shadcn 的 EffortButtons；这里只负责从模型目录查候选
// （models.dev 的 reasoning_options；空 key = 跟随默认模型）。

import * as React from 'react';

import { EffortButtons as AgentEffortButtons } from '@diy-agent/agent-ui-shadcn';

import { modelOfKey } from '../models';
import { useDefaultModelKey, useProviders } from '../store';

/** 从 modelKey 查该模型的 effort 候选；空 key（跟随默认）时查默认模型 */
export function useEffortOptions(modelKey: string): { efforts: readonly string[]; defaultEffort: string } {
    const providers = useProviders();
    const defaultKey = useDefaultModelKey();
    const effective = modelKey.trim() === '' ? defaultKey : modelKey;
    const reasoning = modelOfKey(providers, effective)?.reasoning;
    return React.useMemo(
        () => ({ efforts: reasoning?.efforts ?? [], defaultEffort: reasoning?.defaultEffort ?? '' }),
        [reasoning],
    );
}

export function EffortButtons({
    value,
    efforts,
    onChange,
    busy = false,
}: {
    /** 当前 effort（'' = 缺省） */
    value: string;
    efforts: readonly string[];
    onChange: (value: string) => void;
    busy?: boolean;
}) {
    return <AgentEffortButtons value={value} efforts={efforts} onChange={onChange} busy={busy} />;
}
