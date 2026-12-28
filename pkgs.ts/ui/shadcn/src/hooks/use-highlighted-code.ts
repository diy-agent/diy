// useHighlightedCode —— 把源码变成「每行一个 React 节点」的高亮结果（shiki，异步加载语言）。
//
// 照抄 shadcn 官方 registry 的 `registry/bases/base/hooks/use-highlighted-code.ts`
// （<upstream>/shadcn-ui/ui/apps/v4/registry/bases/base/hooks/use-highlighted-code.ts），
// 只把 import 路径改成本包 lib/highlighter。
//
// 官方行为要点（用它的理由）：
//   · 首帧没有配色也先把代码按行吐出来（`code.split('\n')`），语言包到了再上色 —— 不会白屏；
//   · 已经 tokenize 过的完整行不重算，只有最后一行（还在流式增长）每次重算。

import * as React from 'react';

import { loadHighlighter } from '../lib/highlighter';

export function useHighlightedCode(value: string, language: string) {
    // A trailing newline would render as an extra empty line.
    const code = value.endsWith('\n') ? value.slice(0, -1) : value;
    const [loaded, setLoaded] = React.useState<{
        language: string;
        highlighter: Awaited<ReturnType<typeof loadHighlighter>>;
    } | null>(null);
    const highlighter = loaded?.language === language ? loaded.highlighter : null;

    React.useEffect(() => {
        let cancelled = false;

        loadHighlighter(language)
            .then((next) => {
                if (!cancelled) {
                    setLoaded({ language, highlighter: next });
                }
            })
            .catch(() => {});

        return () => {
            cancelled = true;
        };
    }, [language]);

    // The complete lines, highlighted. While the code streams, only the new
    // lines are tokenized, starting from the grammar state of the last one.
    const [done, setDone] = React.useState<{
        highlighter: typeof highlighter;
        text: string;
        lines: React.ReactNode[];
        state?: Parameters<NonNullable<typeof highlighter>['highlight']>[1];
    }>({ highlighter: null, text: '', lines: [] });

    let next = done;

    if (next.highlighter !== highlighter || !code.startsWith(next.text)) {
        next = { highlighter, text: '', lines: [] };
    }

    const end = code.lastIndexOf('\n') + 1;

    if (highlighter && end > next.text.length) {
        const result = highlighter.highlight(code.slice(next.text.length, end - 1), next.state);

        next = {
            highlighter,
            text: code.slice(0, end),
            lines: [...next.lines, ...result.lines],
            state: result.state,
        };
    }

    if (next !== done) {
        setDone(next);
    }

    // The last line is still being written, so it is tokenized on every render.
    const tail = code.slice(end);

    return React.useMemo(() => {
        if (!highlighter) {
            return code.split('\n');
        }

        return [...next.lines, highlighter.highlight(tail, next.state).lines[0]];
    }, [code, highlighter, next, tail]);
}
