// model-chip.tsx —— 聊天页输入框底栏的模型 / 推理强度入口（可复用，纯 props）。
//
// 从 entity-chat 的 BotConfigChip 抽离：2026-12-24 u66 起**合成一枚 chip** ——
// 模型名为主、effort 值作角标小 label；点开 ModelSelectPanel（搜索表格），
// 推理强度（EffortButtons + 提示 + 附加入口）挪到模型面板里配置。
// entity-chat 与 demo 共用这一份，避免为 demo 重写简化版。

import { ArrowLeft, ArrowRight, ChevronRight } from 'lucide-react';
import * as React from 'react';
import type { ReactNode } from 'react';

import { Button } from '@diy-agent/ui-shadcn';

import { EffortButtons } from './model';
import { ModelSelectPanel } from './model-select';
import type { ModelSelectOption } from './model-table';

// ui-token-ok: 与 entity-chat 原 BotConfigChip 字号一致（10px 小 chip）
const CHIP_TEXT = 'text-[10px]';
// ui-token-ok: 模型名按「前 8 后 8」中间隐藏，宽度上限留 8px 余量给角标（u74）
const CHIP_MAX_W = 'max-w-[160px]';
// u74：模型名太长 —— 前 8 后 8 字符、中间省略（而不是 32 字符宽截断）
export const MODEL_CHIP_LABEL_MAX = 17;
// ui-token-ok: 与 entity-chat 原 BotConfigChip 错误文案宽度一致（120px）
const ERR_MAX_W = 'max-w-[120px]';
// ui-token-ok: 与 entity-chat 原 BotConfigChip effort 提示字号一致（11px）
const HINT_TEXT = 'text-[11px]';

/** 中间截断：**首尾都保留**、中间省略（模型键的账号与模型名都要能认出来） */
export function middleTruncate(text: string, max: number): string {
    if (max <= 1 || text.length <= max) return text;
    const head = Math.ceil((max - 1) / 2);
    const tail = max - 1 - head;
    return `${text.slice(0, head)}…${text.slice(text.length - tail)}`;
}

/**
 * 模型名展示串（**输入框底栏 chip + 只读展示共用这一份**）：
 * 同一个 modelKey 在各处显示同一个串（前 8 后 8、中间省略）。
 */
export function modelChipTextOf(modelLabel: string): string {
    return middleTruncate(modelLabel, MODEL_CHIP_LABEL_MAX);
}

/** 模型名文本（只负责共享表示法；外框 / 按钮 / 只读壳由调用方给） */
export function ModelChipText({ value }: { value: string }): ReactNode {
    return <span className="truncate">{modelChipTextOf(value)}</span>;
}

/** 模型键拆两段展示：`account@provider` 小字 + `model` 大字 */
function splitModelKey(key: string): { prefix: string; model: string } {
    const slash = key.lastIndexOf('/');
    if (slash <= 0 || slash === key.length - 1) return { prefix: '', model: key };
    return { prefix: key.slice(0, slash), model: key.slice(slash + 1) };
}

/** 会话模型面板顶部的「当前模型 ↔ 缺省模型」对照卡（纯 props） */
export function SessionModelHead({
    current,
    defaultKey,
    busy = false,
    error,
    onSetDefault,
    onResetDefault,
    onOpenDefaultConfig,
}: {
    current: string;
    defaultKey: string;
    busy?: boolean;
    error?: string;
    onSetDefault: () => void;
    onResetDefault: () => void;
    onOpenDefaultConfig?: () => void;
}) {
    const same = current !== '' && current === defaultKey;
    const currentParts = splitModelKey(current === '' ? '未配置' : current);
    const defaultParts = splitModelKey(defaultKey === '' ? '未设置' : defaultKey);
    return (
        <div className="rounded-xl border border-border bg-muted/30 p-3">
            <div className="flex items-stretch gap-2">
                <div className="min-w-0 flex-1 rounded-lg bg-card px-3 py-2 ring-1 ring-foreground/10">
                    <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-medium text-muted-foreground">当前模型</span>
                        <span className="text-xs text-muted-foreground/70">本会话</span>
                    </div>
                    <div className="mt-1 min-w-0">
                        {currentParts.prefix === '' ? null : (
                            <span className="block truncate font-mono text-xs text-muted-foreground" title={current}>
                                {currentParts.prefix}
                            </span>
                        )}
                        <code className="block truncate font-mono text-base font-semibold text-foreground" title={current}>
                            {currentParts.model}
                        </code>
                    </div>
                </div>

                <div className="flex shrink-0 flex-col items-center justify-center gap-1" role="group" aria-label="模型赋值">
                    <Button
                        variant="secondary"
                        size="icon"
                        disabled={busy || same || defaultKey === ''}
                        onClick={onResetDefault}
                        title="把缺省赋值给当前（重置本会话）"
                        aria-label="把缺省模型赋值给当前模型"
                        className="border-foreground/20 text-foreground"
                    >
                        <ArrowLeft aria-hidden />
                    </Button>
                    <Button
                        variant="secondary"
                        size="icon"
                        disabled={busy || same || current === ''}
                        onClick={onSetDefault}
                        title="把当前赋值给缺省（新会话沿用）"
                        aria-label="把当前模型赋值给缺省模型"
                        className="border-foreground/20 text-foreground"
                    >
                        <ArrowRight aria-hidden />
                    </Button>
                </div>

                <div className="min-w-0 flex-1 rounded-lg bg-card px-3 py-2 ring-1 ring-foreground/10">
                    <div className="flex items-center justify-between gap-2">
                        <span className="flex items-baseline gap-1.5">
                            <span className="text-xs font-medium text-muted-foreground">缺省模型</span>
                            <span className="text-xs text-muted-foreground/70">新会话</span>
                        </span>
                        {onOpenDefaultConfig === undefined ? null : (
                            <Button
                                variant="ghost"
                                size="xs"
                                onClick={onOpenDefaultConfig}
                                title="打开缺省模型配置页"
                                aria-label="打开缺省模型配置页"
                                className="-my-1 text-muted-foreground"
                            >
                                去配置
                                <ChevronRight aria-hidden />
                            </Button>
                        )}
                    </div>
                    <div className="mt-1 min-w-0">
                        {defaultParts.prefix === '' ? null : (
                            <span className="block truncate font-mono text-xs text-muted-foreground" title={defaultKey}>
                                {defaultParts.prefix}
                            </span>
                        )}
                        <code className="block truncate font-mono text-base font-semibold text-foreground" title={defaultKey}>
                            {defaultParts.model}
                        </code>
                    </div>
                </div>
            </div>
            {error === undefined ? (
                <p className="mt-2 text-xs leading-relaxed text-muted-foreground">
                    当前模型 = 本会话在用的；缺省模型 = 新会话创建时复制的那一份（改它不影响已有会话）。
                </p>
            ) : (
                <p className="mt-2 text-xs leading-relaxed text-destructive">保存失败：{error}</p>
            )}
        </div>
    );
}

export interface ModelConfigChipProps {
    /** 当前模型键（account@provider/model；空 = 跟随默认） */
    modelValue: string;
    /** 模型 chip 显示的文案（如模型名 / 实际生效 key） */
    modelLabel: string;
    modelTitle?: string;
    effort: string;
    efforts: readonly string[];
    options: readonly ModelSelectOption[];
    defaultModelKey?: string;
    onPickModel(key: string): void;
    onChangeEffort(effort: string): void;
    /** 模型搜索表格顶部插一段（如 SessionModelHead） */
    modelPanelHeader?: ReactNode;
    /** 启用/停用写回（不传 = 表格隐藏启用列） */
    onToggleModelEnabled?: (targets: readonly ModelSelectOption[], on: boolean) => void | Promise<void>;
    /** effort 弹窗标题后缀（如「项目机器人」） */
    effortTitle?: string;
    effortHint?: string;
    /** effort 弹窗底部附加（如「去配置页」） */
    effortFooter?: ReactNode;
    busy?: boolean;
    error?: string;
    className?: string;
}

/** 底栏两枚 chip：模型名（点开搜索表格）+ effort（点开档位弹窗） */
export function ModelConfigChip(props: ModelConfigChipProps): ReactNode {
    const {
        modelValue,
        modelLabel,
        modelTitle,
        effort,
        efforts,
        options,
        onPickModel,
        onChangeEffort,
        modelPanelHeader,
        onToggleModelEnabled,
        effortTitle,
        effortHint,
        effortFooter,
        busy = false,
        error,
    } = props;
    const [modelOpen, setModelOpen] = React.useState(false);
    const effortLabel = effort === '' ? '缺省' : effort;
    // u74：缺省也要有角标（否则第一层按钮上看不出 effort 状态）；缺省用淡色，设了值用主色
    const effortBadge = (
        <span
            data-effort-badge
            data-effort-default={effort === '' ? 'true' : undefined}
            className={`pointer-events-none absolute -top-1.5 -right-1.5 rounded-sm px-0.5 font-mono ${CHIP_TEXT} leading-tight ${
                effort === ''
                    ? 'bg-muted text-muted-foreground'
                    : 'bg-primary text-primary-foreground'
            }`}
        >
            {effortLabel}
        </span>
    );
    const effortSection = (
        <div className="rounded-xl border border-border bg-muted/30 p-3" data-effort-config>
            <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-muted-foreground">
                    {`推理强度 · ${effortTitle ?? '机器人'}`}
                </span>
                <span className="text-xs text-muted-foreground/70">{effortLabel}</span>
            </div>
            <div className="mt-1.5">
                <EffortButtons value={effort} efforts={efforts} busy={busy} onChange={onChangeEffort} />
            </div>
            <p className={`mt-1.5 ${HINT_TEXT} text-muted-foreground`}>
                {effortHint ?? '「缺省」= 不指定，交给模型/服务商。'}
            </p>
            {error === undefined ? null : <p className={`${HINT_TEXT} text-destructive`}>{error}</p>}
            {effortFooter}
        </div>
    );
    return (
        <>
            <div className={`flex items-center gap-1 ${props.className ?? ''}`}>
                <button
                    onClick={() => setModelOpen(true)}
                    title={`${modelTitle ?? `模型：${modelLabel} · 点击直接选`} · 推理强度：${effortLabel}`}
                    className={`relative flex ${CHIP_MAX_W} items-center rounded-md border px-1.5 py-0.5 font-mono ${CHIP_TEXT} text-muted-foreground hover:bg-muted`}
                >
                    <ModelChipText value={modelLabel} />
                    {effortBadge}
                </button>
                {error === undefined ? null : (
                    <span className={`${ERR_MAX_W} truncate ${CHIP_TEXT} text-destructive`} title={error}>
                        保存失败
                    </span>
                )}
            </div>

            {modelOpen ? (
                <ModelSelectPanel
                    options={options}
                    current={modelValue}
                    header={
                        <>
                            {modelPanelHeader}
                            {effortSection}
                        </>
                    }
                    {...(onToggleModelEnabled === undefined ? {} : { onToggleEnabled: onToggleModelEnabled })}
                    onPick={(key) => {
                        setModelOpen(false);
                        onPickModel(key);
                    }}
                    onClose={() => setModelOpen(false)}
                />
            ) : null}
        </>
    );
}
