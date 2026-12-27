// BotConfigChip.tsx —— 聊天页底栏模型 / effort 入口（entity-chat 适配层）。
//
// UI 已抽进 @diy-agent/agent-ui-shadcn 的 ModelConfigChip / SessionModelHead / middleTruncate；
// 这里只负责把 diy2 的 bot 配置（store / actions / modelConfig）接到通用组件上。

import { ChevronRight } from 'lucide-react';
import * as React from 'react';

import {
    ModelConfigChip,
    SessionModelHead,
    middleTruncate,
} from '@diy-agent/agent-ui-shadcn';

import type { Chat } from '../model';
import { modelConfig } from '../modelConfig';
import { modelOfKey } from '../models';
import { actions, useBotProfiles, useDefaultModelKey, useProviders, useSessionModelOf } from '../store';
import type { BotProfile } from '../store';
import { useEffortOptions } from './EffortButtons';
import { ChatGoUsageMeter } from './GoUsageMeter';
import { modelSelectOptionsOf } from './ModelSelectPanel';

export { SessionModelHead, middleTruncate };

function typeLabel(type: string): string {
    return type === 'task' ? '任务' : type === 'project' ? '项目' : type;
}

/** 房间的 bot 对应的 profile（按成员反查，不能按类型取第一个） */
export function profileOfChat(chat: Chat, roles: readonly BotProfile[]): BotProfile | undefined {
    return roles.find((item) => item.id === chat.botId) ?? roles.find((item) => item.type === chat.type);
}

export function BotConfigChip({
    chat,
    onManageRoles,
    onOpenModelSettings,
}: {
    chat: Chat;
    onManageRoles?: () => void;
    /** 打开「设置 → 模型」页（缺省模型配置链接）；宿主不传就不画成链接 */
    onOpenModelSettings?: () => void;
}) {
    const allRoles = useBotProfiles();
    const defaultKey = useDefaultModelKey();
    const role = profileOfChat(chat, allRoles);
    const modelValue = role?.modelKey?.trim() ?? '';
    const effort = role?.reasoningEffort?.trim() ?? '';
    const effective = modelValue === '' ? (defaultKey ?? '') : modelValue;
    const actual = useSessionModelOf(chat.id);
    const { efforts } = useEffortOptions(modelValue);
    const providers = useProviders();
    const options = React.useMemo(() => modelSelectOptionsOf(providers), [providers]);

    const [busy, setBusy] = React.useState(false);
    const [error, setError] = React.useState<string>();

    const save = React.useCallback(
        async (patch: { modelKey?: string | null; reasoningEffort?: string | null }): Promise<void> => {
            if (role === undefined) return;
            setBusy(true);
            setError(undefined);
            await actions.setBotModel(role.id, patch).then(
                () => actions.refreshSessions(chat.id),
                (cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)),
            );
            setBusy(false);
        },
        [role, chat.id],
    );

    const configuredLabel = effective === '' ? '未配置模型' : effective;
    const modelLabel = actual === '' ? configuredLabel : actual;
    const currentKey = actual === '' ? effective : actual;
    const modelTitle =
        actual === '' || actual === effective
            ? `模型：${configuredLabel} · 点击直接选`
            : `实际发送：${actual} · 配置：${configuredLabel} · 点击直接选`;

    const setAsDefault = React.useCallback((): void => {
        if (currentKey === '') return;
        setBusy(true);
        setError(undefined);
        void modelConfig.saveDefaultModel(currentKey).then(
            () => {
                setBusy(false);
                actions.refreshSessions(chat.id);
            },
            (cause: unknown) => {
                setBusy(false);
                setError(cause instanceof Error ? cause.message : String(cause));
            },
        );
    }, [currentKey, chat.id]);

    const resetToDefault = React.useCallback((): void => {
        if (defaultKey === '') return;
        void save({
            modelKey: defaultKey,
            reasoningEffort: modelOfKey(providers, defaultKey)?.reasoning?.defaultEffort ?? null,
        });
    }, [defaultKey, providers, save]);

    const onToggleModelEnabled = React.useCallback(
        async (targets: readonly { providerId: string; modelId: string }[], on: boolean): Promise<void> => {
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

    const label = typeLabel(chat.type);
    return (
        <ModelConfigChip
            modelValue={modelValue}
            modelLabel={modelLabel}
            modelTitle={modelTitle}
            effort={effort}
            efforts={efforts}
            options={options}
            onPickModel={(key) => {
                void save({
                    modelKey: key,
                    reasoningEffort: modelOfKey(providers, key)?.reasoning?.defaultEffort ?? null,
                });
            }}
            onChangeEffort={(value) => void save({ reasoningEffort: value === '' ? null : value })}
            modelPanelHeader={
                <div className="flex flex-col gap-2">
                    <SessionModelHead
                        current={currentKey}
                        defaultKey={defaultKey}
                        busy={busy}
                        {...(error === undefined ? {} : { error })}
                        onSetDefault={setAsDefault}
                        onResetDefault={resetToDefault}
                        {...(onOpenModelSettings === undefined ? {} : { onOpenDefaultConfig: onOpenModelSettings })}
                    />
                    {/* opencode-go 套餐限额（三色条）：模型选择面板里也能看 / 手动刷新 */}
                    <ChatGoUsageMeter chat={chat} showRefresh />
                </div>
            }
            onToggleModelEnabled={onToggleModelEnabled}
            effortTitle={`${label}机器人`}
            effortHint={`${label}类型 · 所有${label}机器人共享；「缺省」= 不指定，交给模型/服务商。`}
            effortFooter={
                onManageRoles === undefined ? undefined : (
                    <div className="border-t pt-2">
                        <button
                            type="button"
                            onClick={onManageRoles}
                            className="flex items-center gap-1 rounded px-1 py-0.5 text-[11px] text-muted-foreground hover:bg-muted hover:text-foreground"
                        >
                            去配置页 <ChevronRight className="size-3" />
                        </button>
                    </div>
                )
            }
            busy={busy}
            {...(error === undefined ? {} : { error })}
        />
    );
}
