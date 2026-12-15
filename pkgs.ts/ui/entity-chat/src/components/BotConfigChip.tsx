// BotConfigChip.tsx —— 聊天页输入框底栏的机器人配置入口（三处同构的第三处）。
//
// 用户 2026-11-26：选模型 / 选 effort 拆成两枚独立按钮，选模型按钮**直接**打开模型列表
// （少一步：不再先弹二级面板再点模型名）。两枚都就地改**该类型 bot 的全局**（role 级），
// 不走房间级、不跳配置页；「去配置页」收进 effort 面板，保持底栏只有两枚 chip。
//
// L1 = 底栏两枚 chip：`account@provider/model` 与 effort；
// 模型按钮 → ModelSelectPanel（同构搜索表格）；effort 按钮 → 小面板（档位 + 去配置页）。

import { ArrowLeft, ArrowRight, ChevronRight } from 'lucide-react';
import * as React from 'react';

import { Button } from '@diy-agent/ui-shadcn';

import type { Chat } from '../model';
import { modelConfig } from '../modelConfig';
import { modelOfKey } from '../models';
import { actions, useBotProfiles, useDefaultModelKey, useProviders, useSessionModelOf } from '../store';
import type { BotProfile } from '../store';
import { EffortButtons, useEffortOptions } from './EffortButtons';
import { Modal } from './Dialogs';
import { ModelSelectPanel } from './ModelSelectPanel';

/**
 * 中间截断：**首尾都保留**、中间省略（用户 2026-12-09）。
 *
 * 模型键是 `账号@provider/模型` —— 右边的模型名与左边的账号都要能认出来，
 * 只截尾巴会把「哪个模型」抹掉（`gh@commandcode/deepseek/deepseek-v4.1-…`）。
 * 纯函数，方便单测；悬停仍给完整值（title）。
 */
export function middleTruncate(text: string, max: number): string {
    if (max <= 1 || text.length <= max) return text;
    const head = Math.ceil((max - 1) / 2);
    const tail = max - 1 - head;
    return `${text.slice(0, head)}…${text.slice(text.length - tail)}`;
}

function typeLabel(type: string): string {
    return type === 'task' ? '任务' : type === 'project' ? '项目' : type;
}

/**
 * 房间的 bot 对应的 profile —— **必须按成员反查，不能按类型取第一个**。
 *
 * 2026-11-30 删 primary_flag 时这里退化成「同类型的第一个 profile」，可老库里一个类型
 * 有多个 profile（任务：任务助手 / 任务树与多会话…），第一个不一定属于本房间 —— 改了它，
 * 当前房间的 bot 纹丝不动（用户 2026-12-05 报的「改了模型不生效」）。
 * 成员带着 `profileId`（实例 id 时由它反查出生模板），与 Composer 里 `modelKeyOfChat`
 * 的口径一致；老库成员只有 profile id 时也能直接命中。
 * 只有房间没有成员（无 bot 的通用容器）时才退回类型模板。
 */
export function profileOfChat(chat: Chat, roles: readonly BotProfile[]): BotProfile | undefined {
    // 2026-12-14（#73）：成员表删了 —— 容器那个 bot 就是 `chat.botId`
    return roles.find((item) => item.id === chat.botId) ?? roles.find((item) => item.type === chat.type);
}

/** 模型键拆两段展示：`account@provider` 小字 + `model` 大字（一级视觉） */
function splitModelKey(key: string): { prefix: string; model: string } {
    const slash = key.lastIndexOf('/');
    if (slash <= 0 || slash === key.length - 1) return { prefix: '', model: key };
    return { prefix: key.slice(0, slash), model: key.slice(slash + 1) };
}

/**
 * 会话模型面板顶部的「当前模型 ↔ 缺省模型」对照卡（2026-12-15，u4 视觉重做）。
 *
 * 两个模型是这块面板的**一级视觉**（大号等宽模型名 + 卡片底 + 高对比）；搜索与表格压在下面。
 * 中间两颗按钮是两个方向的赋值：
 *   · ←（上）把缺省赋值给当前：本会话回到当前缺省（仍是快照，后续改缺省不影响它）；
 *   · →（下）把当前赋值给缺省：写 `model.yaml` 的 `defaultModel`（新会话沿用；已有会话各自快照了，不被改）。
 * 两者相等时两颗都禁用 —— 没有可赋的值。
 * 缺省卡右上角的「去配置」跳设置 → 模型页（宿主给回调；不给就不画）。
 */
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
    /** 写缺省失败的原因（+ 面板开着时没有别处可看，就摆在这里） */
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
                            <span
                                className="block truncate font-mono text-xs text-muted-foreground"
                                title={current}
                            >
                                {currentParts.prefix}
                            </span>
                        )}
                        <code
                            className="block truncate font-mono text-base font-semibold text-foreground"
                            title={current}
                        >
                            {currentParts.model}
                        </code>
                    </div>
                </div>

                <div
                    className="flex shrink-0 flex-col items-center justify-center gap-1"
                    role="group"
                    aria-label="模型赋值"
                >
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
                            <span
                                className="block truncate font-mono text-xs text-muted-foreground"
                                title={defaultKey}
                            >
                                {defaultParts.prefix}
                            </span>
                        )}
                        <code
                            className="block truncate font-mono text-base font-semibold text-foreground"
                            title={defaultKey}
                        >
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
    // 实际生效的模型（服务端 session 现算；房间没定 → 数据根 defaultModel）。chip 显示它，
    // 而不是「配置里写了什么」—— 配置没推到会话时，一眼就能看出两者不一致。
    const actual = useSessionModelOf(chat.id);
    const { efforts } = useEffortOptions(modelValue);
    const providers = useProviders();

    const [modelOpen, setModelOpen] = React.useState(false);
    const [effortOpen, setEffortOpen] = React.useState(false);
    const [busy, setBusy] = React.useState(false);
    const [error, setError] = React.useState<string>();

    const save = React.useCallback(
        async (patch: { modelKey?: string | null; reasoningEffort?: string | null }): Promise<void> => {
            if (role === undefined) return;
            setBusy(true);
            setError(undefined);
            // 不用 try/finally：React Compiler 降不了带 finalizer 的 try（组件会退优化）
            await actions.setBotModel(role.id, patch).then(
                // 保存成功后重拉会话：服务端已经把新模型推给已建 session，
                // 这里同步 UI 的「实际模型」（否则 chip 要等下一次面板刷新才变）
                () => actions.refreshSessions(chat.id),
                (cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)),
            );
            setBusy(false);
        },
        [role, chat.id],
    );

    const configuredLabel = effective === '' ? '未配置模型' : effective;
    // 有会话就以它**实际生效**的模型为准；还没建会话时退回配置值
    const modelLabel = actual === '' ? configuredLabel : actual;
    // 当前模型（面板顶部那一条用）：没建会话时就是配置 / 缺省
    const currentKey = actual === '' ? effective : actual;

    /** 把当前模型设为缺省模型（写 model.yaml）—— 旧会话已快照，不会跟着变 */
    const setAsDefault = React.useCallback((): void => {
        if (currentKey === '') return;
        setBusy(true);
        setError(undefined);
        // 不用 try/finally：React Compiler 降不了带 finalizer 的 try（组件会退优化）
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

    /** 把这一个会话的模型重置为当前缺省（快照一份，后续改缺省不影响它） */
    const resetToDefault = React.useCallback((): void => {
        if (defaultKey === '') return;
        setModelOpen(false);
        void save({
            modelKey: defaultKey,
            reasoningEffort: modelOfKey(providers, defaultKey)?.reasoning?.defaultEffort ?? null,
        });
    }, [defaultKey, providers, save]);

    const modelTitle =
        actual === '' || actual === effective
            ? `模型：${configuredLabel} · 点击直接选`
            : `实际发送：${actual} · 配置：${configuredLabel} · 点击直接选`;
    const effortLabel = effort === '' ? '缺省' : effort;

    return (
        <>
            <div className="flex items-center gap-1">
                <button
                    onClick={() => setModelOpen(true)}
                    title={modelTitle}
                    className="flex max-w-[240px] items-center rounded-md border px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground hover:bg-muted"
                >
                    {/* 不再画图标（用户 2026-12-09：省空间）；名字中间截断，首尾都留 */}
                    <span className="truncate">{middleTruncate(modelLabel, 32)}</span>
                </button>
                <button
                    onClick={() => setEffortOpen(true)}
                    title={`推理强度：${effortLabel} · 点击切换`}
                    className="flex items-center rounded-md border px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground hover:bg-muted"
                >
                    <span>{effortLabel}</span>
                </button>
                {error === undefined ? null : <span className="max-w-[120px] truncate text-[10px] text-destructive" title={error}>保存失败</span>}
            </div>

            {/* 选模型：直接弹同构搜索表格，不再经过二级面板 */}
            {modelOpen ? (
                <ModelSelectPanel
                    current={modelValue}
                    header={
                        <SessionModelHead
                            current={currentKey}
                            defaultKey={defaultKey}
                            busy={busy}
                            {...(error === undefined ? {} : { error })}
                            onSetDefault={setAsDefault}
                            onResetDefault={resetToDefault}
                            {...(onOpenModelSettings === undefined
                                ? {}
                                : { onOpenDefaultConfig: onOpenModelSettings })}
                        />
                    }
                    onPick={(key) => {
                        setModelOpen(false);
                        // 换模型 = 默认取该模型第一档 effort，没有就清空
                        void save({
                            modelKey: key,
                            reasoningEffort: modelOfKey(providers, key)?.reasoning?.defaultEffort ?? null,
                        });
                    }}
                    onClose={() => setModelOpen(false)}
                />
            ) : null}

            {/* effort + 去配置页收进一个小面板，底栏保持两枚 chip */}
            {effortOpen ? (
                <Modal title={`推理强度 · ${typeLabel(chat.type)}机器人`} onClose={() => setEffortOpen(false)}>
                    <div className="space-y-3 text-xs">
                        <p className="text-[11px] text-muted-foreground">
                            {typeLabel(chat.type)}类型 · 所有{typeLabel(chat.type)}机器人共享；「缺省」= 不指定，交给模型/服务商。
                        </p>
                        {error === undefined ? null : <p className="text-[11px] text-destructive">{error}</p>}
                        <EffortButtons
                            value={effort}
                            efforts={efforts}
                            busy={busy}
                            onChange={(value) => void save({ reasoningEffort: value === '' ? null : value })}
                        />
                        {onManageRoles === undefined ? null : (
                            <div className="border-t pt-2">
                                <button
                                    type="button"
                                    onClick={onManageRoles}
                                    className="flex items-center gap-1 rounded px-1 py-0.5 text-[11px] text-muted-foreground hover:bg-muted hover:text-foreground"
                                >
                                    去配置页 <ChevronRight className="size-3" />
                                </button>
                            </div>
                        )}
                    </div>
                </Modal>
            ) : null}
        </>
    );
}
