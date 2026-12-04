// ModelChip —— 房间当前模型（一枚可点的 chip）。
//
// 位置：2026-11-24 起在**输入框底栏**，与上下文 / 作业同一行（用户：「上下文、model 和 job
// 都放到输入框内部大框框的最下面，和其他 agent 类似」）。此前它长在房间头部。
//
// 从 App.tsx 挪出来的原因很实际：底栏是 `ComposerBar`（壳层件），而 App 导入 ComposerBar、
// ComposerBar 又要用 ModelChip —— 留在 App 里就成了环。

import { Cpu } from 'lucide-react';

import { acceptsImages, modelLabel } from '../models';
import { useProviders } from '../store';
import { Button } from '@diy-agent/ui-shadcn';

export function ModelChip({
    value,
    onClick,
    readonly = false,
}: {
    value: string;
    onClick?: () => void;
    /**
     * 能力参数（2026-12-04）：只读场景（如左栏 bot 列表）只显示、不给改。
     * 组件保持同一份 —— 而不是在只读处再写一枚「长得像」的纯文本 chip。
     */
    readonly?: boolean;
}) {
    const providers = useProviders();
    const label = modelLabel(providers, value);
    // 收不收图写进 title：贴图前想确认「这个模型看不看得见」，不必去翻模型弹窗
    const vision = acceptsImages(providers, value) ? '收图' : '只收文字';
    if (readonly || onClick === undefined) {
        return (
            <span
                title={`${label} · ${vision}`}
                className="inline-flex items-center gap-1 rounded-md border border-border px-1.5 py-0.5 font-mono text-xs text-muted-foreground"
            >
                <Cpu className="size-3" />
                {label.split(' · ')[0]}
            </span>
        );
    }
    return (
        <Button
            variant="outline"
            size="xs"
            onClick={onClick}
            title={`${label} · ${vision} · 点击切换`}
            className="gap-1 font-mono text-muted-foreground"
        >
            <Cpu className="size-3" />
            {label.split(' · ')[0]}
        </Button>
    );
}
