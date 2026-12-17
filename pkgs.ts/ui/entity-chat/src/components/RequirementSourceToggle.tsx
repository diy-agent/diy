// RequirementSourceToggle.tsx —— 任务页「目标」视图标题栏右端的「源码」开关（2026-12-16 用户：
// 源码按钮放到 view 标题栏 —— 不再在视图体内占一行）。
import { Code2, ListTree } from 'lucide-react';
import * as React from 'react';

import { useRequirementsSource } from '../requirementsSource';

export function RequirementSourceToggle(): React.JSX.Element {
    const [source, setSource] = useRequirementsSource();
    return (
        <button
            type="button"
            onClick={() => setSource(!source)}
            title={source ? '回到批次列表' : '看源码（模型读到的 YAML 原文）'}
            aria-pressed={source}
            className={`flex shrink-0 items-center gap-1 rounded border px-1.5 py-0.5 text-xs ${
                source
                    ? 'border-foreground/25 bg-foreground/10 text-foreground'
                    : 'border-border text-muted-foreground hover:bg-muted'
            }`}
        >
            {source ? <ListTree className="size-3" /> : <Code2 className="size-3" />}
        </button>
    );
}
