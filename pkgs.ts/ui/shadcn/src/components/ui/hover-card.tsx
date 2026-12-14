import { PreviewCard as PreviewCardPrimitive } from '@base-ui/react/preview-card';
import { cn } from '../../lib/cn';

function HoverCard({ ...props }: PreviewCardPrimitive.Root.Props) {
    return <PreviewCardPrimitive.Root data-slot="hover-card" {...props} />;
}

function HoverCardTrigger({ ...props }: PreviewCardPrimitive.Trigger.Props) {
    return <PreviewCardPrimitive.Trigger data-slot="hover-card-trigger" {...props} />;
}

function HoverCardContent({
    className,
    side = 'bottom',
    sideOffset = 4,
    align = 'center',
    alignOffset = 4,
    ...props
}: PreviewCardPrimitive.Popup.Props &
    Pick<PreviewCardPrimitive.Positioner.Props, 'align' | 'alignOffset' | 'side' | 'sideOffset'>) {
    return (
        <PreviewCardPrimitive.Portal data-slot="hover-card-portal">
            <PreviewCardPrimitive.Positioner
                align={align}
                alignOffset={alignOffset}
                side={side}
                sideOffset={sideOffset}
                /* 空间不足时自动翻到另一侧 / 横向挪开（2026-12-12 用户：不要永远往下弹） */
                collisionAvoidance={{ side: 'flip', align: 'shift' }}
                className="isolate z-50"
            >
                <PreviewCardPrimitive.Popup
                    data-slot="hover-card-content"
                    className={cn(
                        'cn-hover-card-content cn-hover-card-content-logical z-50 origin-(--transform-origin) outline-hidden',
                        className,
                    )}
                    {...props}
                />
            </PreviewCardPrimitive.Positioner>
        </PreviewCardPrimitive.Portal>
    );
}

export { HoverCard, HoverCardTrigger, HoverCardContent };
