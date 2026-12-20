// model-select.tsx —— 统一的「模型选择」面板（可复用，纯 props，不依赖 Provider）。
//
// 当前聊天页（entity-chat）与 demo（agent-demo）共用这一份：
//   · 点一下 → 弹出搜索表格 → 选一个 account@provider/model 写回；
//   · 每行启用开关 / 全部启用·全部禁用（可选 onToggleEnabled）；
//   · 列选择器 / 模态与能力切片过滤 / 排序 / 「显示禁用模型」开关。
//
// 表格本体 2026-12-20 抽到 `model-table.tsx`：工作台的「设置 → 模型」页用同一张表，
// 两处不能各写一份（会漂移）。这里只剩弹窗外壳与胶囊按钮。
//
// 数据由宿主以 `options: ModelSelectOption[]` 注入：本组件不认识具体 provider，也不猜默认。

import * as React from 'react';

// ui-token-ok: 与 entity-chat 原 ModelSelectPanel 弹窗限高（视口减两侧 1rem 边距）一致
const DIALOG_MAX_H = 'max-h-[calc(100vh-2rem)]';
// ui-token-ok: 与 entity-chat 原 ModelSelectPanel 字号一致
const SIZE_11 = 'text-[11px]';

import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@diy-agent/ui-shadcn';

import { ModelTable, type ModelSelectOption } from './model-table';

export function ModelSelectPanel({
    title = '选择模型',
    options,
    current,
    onPick,
    onClose,
    header,
    onToggleEnabled,
}: {
    title?: string;
    /** 可选模型（扁平列表；由宿主从目录 / 模型 store 拍平） */
    options: readonly ModelSelectOption[];
    /** 当前 modelKey（account@provider/model）；空串 = 跟随默认 */
    current: string;
    onPick: (key: string) => void;
    onClose: () => void;
    /** 面板顶部插一段（会话场景用：当前模型 → 缺省模型那一条） */
    header?: React.ReactNode;
    /** 启用/停用（单行或批量）；不传 = 不显示启用列与批量按钮 */
    onToggleEnabled?: (targets: readonly ModelSelectOption[], on: boolean) => void | Promise<void>;
}) {
    return (
        <Dialog
            open
            onOpenChange={(next) => {
                if (!next) onClose();
            }}
        >
            {/* `max-h`/`overflow-y-auto`：内容（头部 + 搜索/筛选表单 + 54vh 表格）在矮视口下
                会超过 100vh，弹窗居中后顶部表单落到屏幕外看不见 —— 限高后整体可滚，表单始终在顶。 */}
            <DialogContent className={`${DIALOG_MAX_H} overflow-y-auto sm:max-w-3xl`}>
                <DialogHeader>
                    <DialogTitle>{title}</DialogTitle>
                </DialogHeader>
                <div className="min-w-0 space-y-2">
                {header === undefined ? null : header}
                <ModelTable
                    options={options}
                    current={current}
                    onPick={onPick}
                    // 聊天页的选模型表：禁用的默认不显示（要看用「显示禁用模型」开关）
                    defaultShowDisabled={false}
                    {...(onToggleEnabled === undefined ? {} : { onToggleEnabled })}
                />
                </div>
            </DialogContent>
        </Dialog>
    );
}

/**
 * 极简模型胶囊：显示 `account@provider/model`，点开 ModelSelectPanel。
 * 三处同构的 L1 入口 —— 只显示与触发，不认识数据从哪来。
 */
export function ModelSelectButton({
    value,
    options,
    defaultModelKey = '',
    onPick,
    emptyText,
    displayName = false,
}: {
    value: string;
    options: readonly ModelSelectOption[];
    defaultModelKey?: string;
    onPick: (key: string) => void;
    /** 空值时的文案。不传 = 「跟随默认 · 当前值」；传了就用它（默认模型配置页用「未设置」）*/
    emptyText?: string;
    /** 非空时显示 modelName 而不是原 key（缺省保持 entity-chat 原样显示 key） */
    displayName?: boolean;
}) {
    const [open, setOpen] = React.useState(false);
    const defaultKey = defaultModelKey;
    // 空 = 跟随全局默认：把当前实际生效的默认值显示出来，别只说「跟随」让人猜
    const shown =
        value === ''
            ? emptyText !== undefined
                ? emptyText
                : defaultKey === ''
                  ? '跟随全局默认（还没配）'
                  : `跟随默认 · ${defaultKey}`
            : displayName
              ? (options.find((option) => option.key === value)?.modelName ?? value)
              : value;
    return (
        <>
            <button
                type="button"
                onClick={() => setOpen(true)}
                title={value === '' ? `跟随全局默认：${defaultKey === '' ? '还没配' : defaultKey}` : value}
                className={`max-w-full truncate rounded border border-border px-2 py-0.5 text-left font-mono ${SIZE_11} hover:border-ring hover:bg-muted`}
            >
                {shown}
            </button>
            {open ? (
                <ModelSelectPanel
                    options={options}
                    current={value}
                    onPick={(key) => {
                        setOpen(false);
                        onPick(key);
                    }}
                    onClose={() => setOpen(false)}
                />
            ) : null}
        </>
    );
}
