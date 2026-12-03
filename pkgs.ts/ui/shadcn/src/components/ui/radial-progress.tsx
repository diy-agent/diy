import { cn } from '../../lib/cn';

/**
 * 圆形进度：窗口占用这类「一眼比例」的小指标 —— 比横条省宽度，适合放在一行里。
 *
 * 尺寸刻意小（16px / 2px 笔划）：它是**信息图示**，不是可交互控件；精确数字放 tooltip。
 * 色档沿用 DESIGN §1 的四档状态色（primary / amber / destructive）。
 */
function RadialProgress({
    className,
    value,
    tone = 'primary',
    size = 16,
    strokeWidth = 2,
    label,
}: {
    className?: string;
    /** 0~100；null / undefined = 不确定（只画轨道） */
    value?: number | null;
    tone?: 'primary' | 'amber' | 'destructive';
    size?: number;
    strokeWidth?: number;
    /** 无障碍标签（读屏用；视觉上由旁边的文字承担） */
    label?: string;
}) {
    const radius = (size - strokeWidth) / 2;
    const circumference = 2 * Math.PI * radius;
    const pct = value === null || value === undefined ? 0 : Math.max(0, Math.min(100, value));
    const toneClass =
        tone === 'amber' ? 'stroke-amber-500' : tone === 'destructive' ? 'stroke-destructive' : 'stroke-primary';
    return (
        <svg
            className={cn('shrink-0', className)}
            width={size}
            height={size}
            viewBox={`0 0 ${size} ${size}`}
            role="img"
            aria-label={label}
        >
            <circle
                cx={size / 2}
                cy={size / 2}
                r={radius}
                fill="none"
                strokeWidth={strokeWidth}
                className="stroke-foreground/15"
            />
            {pct > 0 && (
                <circle
                    cx={size / 2}
                    cy={size / 2}
                    r={radius}
                    fill="none"
                    strokeWidth={strokeWidth}
                    strokeLinecap="round"
                    strokeDasharray={`${(circumference * pct) / 100} ${circumference}`}
                    transform={`rotate(-90 ${size / 2} ${size / 2})`}
                    className={toneClass}
                />
            )}
        </svg>
    );
}

export { RadialProgress };
