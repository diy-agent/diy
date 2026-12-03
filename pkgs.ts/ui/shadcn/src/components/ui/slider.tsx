import { Slider as SliderPrimitive } from '@base-ui/react/slider';

import { cn } from '../../lib/cn';

/**
 * 单值滑杆（Base UI 原语）。用于「数值型小参数」，替代一个常年显示裸数字的 Input：
 * 参数取值范围小（如保留轮次 0~10）时，拖动比输入框更直接，也不容易输成负值 / 空串。
 */
function Slider({
    className,
    value,
    min = 0,
    max = 100,
    ...props
}: SliderPrimitive.Root.Props) {
    const values = Array.isArray(value) ? value : typeof value === 'number' ? [value] : [min];

    return (
        <SliderPrimitive.Root
            className={cn('w-full', className)}
            min={min}
            max={max}
            value={value}
            thumbAlignment="edge"
            {...props}
        >
            <SliderPrimitive.Control className="relative flex w-full touch-none items-center select-none data-[disabled]:opacity-50">
                <SliderPrimitive.Track className="relative h-1 w-full grow overflow-hidden rounded-full bg-muted">
                    <SliderPrimitive.Indicator
                        data-slot="slider-range"
                        className="h-full bg-primary/70"
                    />
                </SliderPrimitive.Track>
                {values.map((_, index) => (
                    <SliderPrimitive.Thumb
                        key={index}
                        data-slot="slider-thumb"
                        className="block size-3 shrink-0 rounded-full border border-border bg-background shadow-sm transition-colors focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/50 disabled:pointer-events-none"
                    />
                ))}
            </SliderPrimitive.Control>
        </SliderPrimitive.Root>
    );
}

export { Slider };
