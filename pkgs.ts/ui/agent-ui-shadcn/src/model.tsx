// model.tsx —— shadcn 皮肤的模型 / 推理强度组件（可复用，纯 props，不依赖 Provider）。
//
// 对齐当前聊天页（entity-chat）的模型面：
//   · ModelPicker：provider → account → model 三段，产物是 `account@provider/model`；
//   · EffortButtons：推理强度档位来自模型目录（reasoning.efforts），永远保留「缺省」占位；
//   · ModelConfigPanel：两者组合，可配进任意 Agent 页面。

import type { ReactNode } from 'react';

import type { AgentModelOption } from '@diy-agent/agent-protocol';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue, cn } from '@diy-agent/ui-shadcn';

// ui-token-ok: 与 entity-chat 原 EffortButtons 样式一致（抽离不改外观，11px 小胶囊）
const EFFORT_TEXT = 'text-[11px]';

interface ParsedModelKey {
    account: string;
    provider: string;
    model: string;
}

function parseKey(value: string): ParsedModelKey | undefined {
    const at = value.indexOf('@');
    const slash = value.indexOf('/', at + 1);
    if (at <= 0 || slash <= at + 1 || slash === value.length - 1) return undefined;
    return { account: value.slice(0, at), provider: value.slice(at + 1, slash), model: value.slice(slash + 1) };
}

export interface ModelPickerProps {
    /** 当前模型键（`account@provider/model`；空 = 跟随默认） */
    value?: string;
    /** 可选模型目录（扁平；组件按 provider / account 分组） */
    models: readonly AgentModelOption[];
    onChange(modelKey: string): void;
    disabled?: boolean;
    className?: string;
}

/** provider → account → model 三段选择器 */
export function ModelPicker({ value, models, onChange, disabled, className }: ModelPickerProps): ReactNode {
    if (models.length === 0) {
        return <p className={cn('text-xs text-muted-foreground', className)}>模型目录还没配置</p>;
    }
    const providers: string[] = [];
    for (const option of models) if (!providers.includes(option.provider)) providers.push(option.provider);
    const providerLabel = (id: string): string => models.find((option) => option.provider === id)?.providerName ?? id;
    const accountLabel = (providerId: string, name: string): string => {
        const option = models.find((item) => item.provider === providerId && item.account === name);
        return option?.accountConfigured === false ? `${name}（未填 key）` : name;
    };
    const parsed = value === undefined || value.trim() === '' ? undefined : parseKey(value);
    const provider = providers.includes(parsed?.provider ?? '') ? parsed!.provider : providers[0]!;
    const providerModels = models.filter((option) => option.provider === provider);
    const accounts: string[] = [];
    for (const option of providerModels) {
        const account = option.account ?? '';
        if (account !== '' && !accounts.includes(account)) accounts.push(account);
    }
    const account =
        parsed !== undefined && accounts.includes(parsed.account) ? parsed.account : (accounts[0] ?? undefined);
    const accountModels = providerModels.filter((option) => (option.account ?? '') === (account ?? ''));
    const model = accountModels.find((option) => option.model === parsed?.model)?.model ?? accountModels[0]?.model;

    const pick = (next: { provider?: string; account?: string; model?: string }): void => {
        const nextProvider = next.provider ?? provider;
        const nextProviderModels = models.filter((option) => option.provider === nextProvider);
        const nextAccounts: string[] = [];
        for (const option of nextProviderModels) {
            const name = option.account ?? '';
            if (name !== '' && !nextAccounts.includes(name)) nextAccounts.push(name);
        }
        const nextAccount = next.account ?? (account !== undefined && nextAccounts.includes(account) ? account : nextAccounts[0]);
        if (nextAccount === undefined) return;
        const nextModels = nextProviderModels.filter((option) => (option.account ?? '') === nextAccount);
        const nextModel =
            next.model !== undefined && nextModels.some((option) => option.model === next.model)
                ? next.model
                : nextModels[0]?.model;
        if (nextModel === undefined) return;
        onChange(`${nextAccount}@${nextProvider}/${nextModel}`);
    };

    return (
        <div className={cn('space-y-2', className)} data-model-picker>
            <div className="grid grid-cols-3 gap-2">
            <label className="block text-xs">
                <span className="mb-1 block text-muted-foreground">provider</span>
                <Select
                    value={provider}
                    onValueChange={(next) => pick({ provider: String(next) })}
                    disabled={disabled === true}
                >
                    <SelectTrigger size="sm" className="w-full">
                        <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                        {providers.map((id) => (
                            <SelectItem key={id} value={id}>
                                {providerLabel(id)}
                            </SelectItem>
                        ))}
                    </SelectContent>
                </Select>
            </label>
            <label className="block text-xs">
                <span className="mb-1 block text-muted-foreground">account</span>
                <Select
                    value={account ?? ''}
                    onValueChange={(next) => pick({ account: String(next) })}
                    disabled={disabled === true || account === undefined}
                >
                    <SelectTrigger size="sm" className="w-full">
                        <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                        {accounts.map((name) => (
                            <SelectItem key={name} value={name}>
                                {accountLabel(provider, name)}
                            </SelectItem>
                        ))}
                    </SelectContent>
                </Select>
            </label>
            <label className="block text-xs">
                <span className="mb-1 block text-muted-foreground">model</span>
                <Select
                    value={model ?? ''}
                    onValueChange={(next) => pick({ model: String(next) })}
                    disabled={disabled === true || model === undefined}
                >
                    <SelectTrigger size="sm" className="w-full">
                        <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                        {accountModels.map((option) => (
                            <SelectItem key={option.model} value={option.model}>
                                {option.label ?? option.model}
                            </SelectItem>
                        ))}
                    </SelectContent>
                </Select>
            </label>
            </div>
        </div>
    );
}

export interface EffortButtonsProps {
    /** 当前推理强度（'' = 缺省） */
    value?: string;
    /** 可选档位（来自模型目录 reasoning.efforts） */
    efforts: readonly string[];
    onChange(effort: string): void;
    busy?: boolean;
    className?: string;
}

/** 推理强度选项按钮组：永远显示「缺省」占位 */
export function EffortButtons({ value, efforts, onChange, busy, className }: EffortButtonsProps): ReactNode {
    // 去重：缺省 + 模型候选（有些模型 efforts 里就含 none，跟缺省同名也不重复画）
    const options: string[] = [''];
    for (const effort of efforts) if (effort !== '' && !options.includes(effort)) options.push(effort);
    return (
        <div className={cn('flex flex-wrap gap-1.5', className)} data-effort-buttons>
            {options.map((effort) => (
                <button
                    key={effort}
                    type="button"
                    aria-pressed={(value ?? '') === effort}
                    disabled={busy === true}
                    onClick={() => onChange(effort)}
                    className={`rounded-full border px-2.5 py-0.5 ${EFFORT_TEXT} disabled:opacity-40 ${
                        (value ?? '') === effort
                            ? 'border-ring bg-muted font-medium'
                            : 'border-border text-muted-foreground hover:bg-muted/60'
                    }`}
                >
                    {effort === '' ? '缺省' : effort}
                </button>
            ))}
        </div>
    );
}

export interface ModelConfigPanelProps {
    models: readonly AgentModelOption[];
    modelKey?: string;
    reasoningEffort?: string;
    onChange(patch: { modelKey?: string; reasoningEffort?: string }): void | Promise<void>;
    busy?: boolean;
    className?: string;
}

/** 模型 + 推理强度组合面板（纯 props；配进任意 Agent 页面） */
export function ModelConfigPanel({
    models,
    modelKey,
    reasoningEffort,
    onChange,
    busy,
    className,
}: ModelConfigPanelProps): ReactNode {
    const effectiveKey = modelKey === undefined || modelKey.trim() === '' ? models[0]?.modelKey : modelKey;
    const selected = models.find((option) => option.modelKey === effectiveKey) ?? models[0];
    const efforts = selected?.efforts ?? [];
    return (
        <div className={cn('flex flex-col gap-2', className)} data-model-config-panel>
            <ModelPicker
                models={models}
                {...(modelKey === undefined ? {} : { value: modelKey })}
                disabled={busy === true}
                onChange={(next) => void onChange({ modelKey: next })}
            />
            <EffortButtons
                efforts={efforts}
                {...(reasoningEffort === undefined ? {} : { value: reasoningEffort })}
                busy={busy === true}
                onChange={(effort) => void onChange({ reasoningEffort: effort })}
            />
        </div>
    );
}
