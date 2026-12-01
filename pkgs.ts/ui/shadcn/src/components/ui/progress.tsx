import { Progress as ProgressPrimitive } from '@base-ui/react/progress';

import { cn } from '../../lib/cn';

/**
 * 进度条：一条轨道 + 指示条（Base UI 原语，带 aria 语义）。
 *
 * 色档只有三档（DESIGN §1 的四档状态色）：primary 常规、amber 接近阈值、destructive 超限。
 * 尺寸刻意很小（h-1.5）：它是**信息图示**，不是可交互控件 —— 面板里每行一条，别跟按钮抢注意力。
 */
function Progress({
    className,
    value = null,
    tone = 'primary',
    ...props
}: Omit<ProgressPrimitive.Root.Props, 'value'> & {
    /** null = 不确定进度（轨道空着）；缺省 null 与 Base UI 同义 */
    value?: number | null;
    tone?: 'primary' | 'amber' | 'destructive';
}) {
    return (
        <ProgressPrimitive.Root value={value} className={cn('flex w-full', className)} {...props}>
            <ProgressPrimitive.Track className="relative h-2 w-full overflow-hidden rounded-full bg-foreground/10 ring-1 ring-inset ring-border/40">
                <ProgressPrimitive.Indicator
                    data-slot="progress-indicator"
                    className={cn(
                        'h-full rounded-full transition-all',
                        tone === 'amber'
                            ? 'bg-amber-500'
                            : tone === 'destructive'
                              ? 'bg-destructive'
                              : 'bg-primary',
                    )}
                />
            </ProgressPrimitive.Track>
        </ProgressPrimitive.Root>
    );
}

export { Progress };
