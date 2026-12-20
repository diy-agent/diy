// ModelSelectPanel.tsx —— entity-chat 的模型选择适配层。
//
// UI（搜索表格 / 模型 chip / 列选择 / 筛选 / 启用开关）已抽进 @diy-agent/agent-ui-shadcn；
// 这里只负责把 diy2 的模型目录（useProviders）拍平成通用选项，并把启用/停用写回 modelConfig。

import * as React from 'react';

import {
    ModelSelectButton as SharedModelSelectButton,
    ModelSelectPanel as SharedModelSelectPanel,
    loadCols,
    saveCols,
    type ModelSelectOption,
} from '@diy-agent/agent-ui-shadcn';

import { modelConfig } from '../modelConfig';
import type { ModelInfo } from '../models';
import { useDefaultModelKey, useProviders } from '../store';

export { loadCols, saveCols };
export type { ModelSelectOption };

export function modelSelectOptionsOf(providers: ReturnType<typeof useProviders>): ModelSelectOption[] {
    const out: ModelSelectOption[] = [];
    for (const provider of providers) {
        for (const account of provider.accounts) {
            if (!account.configured) continue;
            for (const model of provider.models) {
                out.push({
                    key: `${account.name}@${provider.id}/${model.id}`,
                    providerId: provider.id,
                    providerName: provider.name,
                    account: account.name,
                    modelId: model.id,
                    modelName: model.name,
                    enabled: model.enabled ?? true,
                    ...(model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow }),
                    ...(model.cost === undefined ? {} : { cost: model.cost }),
                    ...(model.costSource === undefined ? {} : { costSource: model.costSource }),
                    ...(model.capabilities === undefined
                        ? {}
                        : { capabilities: model.capabilities as ModelInfo['capabilities'] }),
                });
            }
        }
    }
    return out;
}

export function ModelSelectPanel({
    title = '选择模型',
    current,
    onPick,
    onClose,
    header,
}: {
    title?: string;
    /** 当前 modelKey（account@provider/model）；空串 = 跟随默认 */
    current: string;
    onPick: (key: string) => void;
    onClose: () => void;
    /** 面板顶部插一段（会话场景用：当前模型 → 缺省模型那一条） */
    header?: React.ReactNode;
}) {
    const providers = useProviders();
    const options = React.useMemo(() => modelSelectOptionsOf(providers), [providers]);
    const onToggleEnabled = React.useCallback(
        async (targets: readonly ModelSelectOption[], on: boolean): Promise<void> => {
            const byProvider = new Map<string, string[]>();
            for (const target of targets) {
                const list = byProvider.get(target.providerId) ?? [];
                list.push(target.modelId);
                byProvider.set(target.providerId, list);
            }
            for (const [providerId, ids] of byProvider) {
                const provider = providers.find((entry) => entry.id === providerId);
                if (provider === undefined) continue;
                const enabledIds = new Set(provider.models.filter((m) => m.enabled).map((m) => m.id));
                for (const id of ids) {
                    if (on) enabledIds.add(id);
                    else enabledIds.delete(id);
                }
                const disabled = provider.models.map((m) => m.id).filter((id) => !enabledIds.has(id));
                await modelConfig.saveProvider({
                    providerId,
                    filter: { include: null, exclude: disabled.length === 0 ? null : disabled },
                });
            }
        },
        [providers],
    );
    return (
        <SharedModelSelectPanel
            title={title}
            options={options}
            current={current}
            onPick={onPick}
            onClose={onClose}
            {...(header === undefined ? {} : { header })}
            onToggleEnabled={onToggleEnabled}
        />
    );
}

/**
 * 极简模型胶囊：显示模型名（或 account@provider/model），点开 ModelSelectPanel。
 */
export function ModelSelectButton({
    value,
    onPick,
    emptyText,
}: {
    value: string;
    onPick: (key: string) => void;
    /** 空值时的文案。不传 = 「跟随默认 · 当前值」；传了就用它（默认模型配置页用「未设置」）*/
    emptyText?: string;
}) {
    const providers = useProviders();
    const defaultKey = useDefaultModelKey();
    const options = React.useMemo(() => modelSelectOptionsOf(providers), [providers]);
    return (
        <SharedModelSelectButton
            value={value}
            options={options}
            defaultModelKey={defaultKey}
            onPick={onPick}
            {...(emptyText === undefined ? {} : { emptyText })}
        />
    );
}
