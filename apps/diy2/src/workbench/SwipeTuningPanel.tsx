// SwipeTuningPanel —— 横向滑动收栏的手感参数调试板（批 32 u94）。
//
// 从全局助理标题栏「⋯」→「滑动参数」打开。改一个参数立即生效（手势代码每次现取
// getSwipeParams()，不用刷新），值落 localStorage `workbench:swipe-params`。

import * as React from 'react';
import { RotateCcw, X } from 'lucide-react';

import { Button } from '@diy-agent/ui-shadcn';
import {
    DEFAULT_SWIPE_PARAMS,
    resetSwipeParams,
    setSwipeParam,
    useSwipeParams,
    type SwipeParams,
} from '@diy-agent/workbench-shell';

import { useSwipeTuningOpenSignal } from './swipeTuningOpen';

interface FieldSpec {
    key: keyof SwipeParams;
    label: string;
    hint: string;
    min: number;
    max: number;
    step: number;
    digits: number;
}

const FIELDS: readonly FieldSpec[] = [
    { key: 'directionRatio', label: '方向门槛', hint: '|dx| > |dy| × 它才算横向手势', min: 0, max: 2, step: 0.05, digits: 2 },
    { key: 'gain', label: '滑动倍率', hint: 'deltaX 放大倍数（1 = 1:1 跟手）', min: 0.4, max: 3, step: 0.05, digits: 2 },
    { key: 'flickSpeed', label: '甩动阈值', hint: 'px/ms，达到即按甩动投影下一档', min: 0.05, max: 2, step: 0.05, digits: 2 },
    { key: 'projectMs', label: '甩动投影', hint: 'ms，target = 当前 + 速度 × 它', min: 0, max: 400, step: 10, digits: 0 },
    { key: 'settleMs', label: '快滑落档等待', hint: 'ms，速度够快时的停手判定', min: 10, max: 300, step: 5, digits: 0 },
    { key: 'slowSpeed', label: '慢速阈值', hint: 'px/ms，低于它按慢速（停住不吸）', min: 0.02, max: 1, step: 0.02, digits: 2 },
    { key: 'settleSlowMs', label: '非 mac 慢落档', hint: 'ms，没有手势结束事件的平台用', min: 50, max: 1500, step: 10, digits: 0 },
    { key: 'springMinMs', label: '弹簧最短', hint: 'ms，吸附动画最短时长', min: 20, max: 400, step: 10, digits: 0 },
    { key: 'springMaxMs', label: '弹簧最长', hint: 'ms，吸附动画最长时长', min: 40, max: 600, step: 10, digits: 0 },
    { key: 'springBaseMs', label: '弹簧基础', hint: 'ms，时长 = 基础 + 距离 / 分母', min: 0, max: 300, step: 10, digits: 0 },
    { key: 'springPerPx', label: '弹簧距离分母', hint: 'px，越大时长随距离增长越慢', min: 300, max: 4000, step: 100, digits: 0 },
    { key: 'rubberDim', label: '橡皮筋上限', hint: 'px，越界拖动的最大位移', min: 20, max: 300, step: 10, digits: 0 },
];

export function SwipeTuningPanel(): React.JSX.Element | null {
    const signal = useSwipeTuningOpenSignal();
    const [open, setOpen] = React.useState(false);
    // 信号 > 0 且与上次不同就打开
    React.useEffect(() => {
        if (signal > 0) setOpen(true);
    }, [signal]);
    const params = useSwipeParams();

    if (!open) return null;

    return (
        <div
            className="fixed top-14 right-4 z-50 w-80 rounded-md border border-border bg-background p-3 text-xs shadow-lg"
            role="dialog"
            aria-label="滑动参数"
            data-swipe-ignore="true"
        >
            <div className="mb-2 flex items-center justify-between gap-2">
                <span className="font-medium">滑动参数（改完立即生效）</span>
                <div className="flex items-center gap-1">
                    <Button
                        variant="ghost"
                        size="icon-xs"
                        title="恢复默认值"
                        aria-label="恢复默认值"
                        onClick={() => {
                            resetSwipeParams();
                        }}
                    >
                        <RotateCcw className="size-3.5" aria-hidden />
                    </Button>
                    <Button
                        variant="ghost"
                        size="icon-xs"
                        title="关闭"
                        aria-label="关闭滑动参数面板"
                        onClick={() => {
                            setOpen(false);
                        }}
                    >
                        <X className="size-3.5" aria-hidden />
                    </Button>
                </div>
            </div>
            <div className="max-h-[70vh] space-y-2 overflow-y-auto pr-1">
                {FIELDS.map((field) => {
                    const value = params[field.key];
                    const changed = value !== DEFAULT_SWIPE_PARAMS[field.key];
                    return (
                        <label key={field.key} className="block space-y-0.5">
                            <span className="flex items-center justify-between gap-2">
                                <span className="text-muted-foreground" title={field.hint}>
                                    {field.label}
                                </span>
                                <span className={changed ? 'font-mono text-primary' : 'font-mono'}>
                                    {value.toFixed(field.digits)}
                                    {changed ? `（默认 ${DEFAULT_SWIPE_PARAMS[field.key].toFixed(field.digits)}）` : ''}
                                </span>
                            </span>
                            <input
                                type="range"
                                className="w-full accent-primary"
                                min={field.min}
                                max={field.max}
                                step={field.step}
                                value={value}
                                onChange={(event) => {
                                    setSwipeParam(field.key, Number(event.target.value));
                                }}
                            />
                            <span className="block text-muted-foreground/80">{field.hint}</span>
                        </label>
                    );
                })}
            </div>
        </div>
    );
}
