// PageEvalControls.tsx —— 全局页面助手 page.eval 的两个开关入口（批 6）。
//
//   · PageEvalSwitch —— 标题栏菜单项（按钮：脚本开/关；开 = bg-primary/primary-foreground 高对比，
//     关 = ghost muted-foreground → hover bg-accent）；
//   · EvalAvatarAux —— 收成头像球 / 抽屉轨道时叠在头像右上角的特殊辅助图标：
//     开启常显（card/ring 外壳 + primary 图标），关闭时悬浮才显示；点一下直接切。
//
// 两处都读写 assistantEval 同一份 localStorage 状态；usePageBridge 的 evalEnabled 也读它。

import { Button } from '@diy-agent/ui-shadcn';
import { SquareCode } from 'lucide-react';

import { setAssistantEval, useAssistantEval } from './assistantEval';

export function PageEvalSwitch(): React.JSX.Element {
    const on = useAssistantEval();
    return (
        <Button
            variant="ghost"
            size="xs"
            data-agent-id="page-assistant.eval"
            data-no-drag
            aria-pressed={on}
            aria-label="页面脚本执行（page.eval）"
            title={
                on
                    ? '页面脚本执行（page.eval）：已开启（点击关闭；每次执行前仍会弹页面确认）'
                    : '页面脚本执行（page.eval）：已关闭（点击开启；执行前会弹页面确认）'
            }
            className={
                on
                    ? 'h-6 gap-1 bg-primary px-1.5 text-xs text-primary-foreground hover:bg-primary/80 hover:text-primary-foreground'
                    : 'h-6 gap-1 px-1.5 text-xs text-muted-foreground hover:bg-accent hover:text-accent-foreground'
            }
            onClick={() => {
                setAssistantEval(!on);
            }}
        >
            <SquareCode className="size-3.5" aria-hidden />
            脚本
        </Button>
    );
}

export function EvalAvatarAux(): React.JSX.Element {
    const on = useAssistantEval();
    return (
        <button
            type="button"
            data-agent-id="page-assistant.eval.avatar"
            data-no-drag
            aria-pressed={on}
            aria-label={on ? '页面脚本执行（page.eval）：已开启' : '页面脚本执行（page.eval）：已关闭'}
            title={
                on
                    ? '页面脚本执行（page.eval）：已开启（点击关闭）'
                    : '页面脚本执行（page.eval）：已关闭（点击开启）'
            }
            className={`absolute -top-1 -right-1 flex size-5 items-center justify-center rounded-full border shadow-sm transition-opacity ${
                on
                    ? 'border-ring/60 bg-card text-primary opacity-100'
                    : 'border-border bg-card text-muted-foreground opacity-0 group-hover:opacity-100 hover:bg-accent hover:text-accent-foreground'
            }`}
            onClick={(event) => {
                event.stopPropagation();
                setAssistantEval(!on);
            }}
        >
            <SquareCode className="size-3" aria-hidden />
        </button>
    );
}
