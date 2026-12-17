// NextRequestView —— 聊天页「下次请求」预览 tab：**一个编辑器文本比较**。
//
// 「请求本质是一个 JSON/YAML 数据结构」：这里不再拆 system / tools / messages 指标，
// 只把两份请求全文（上一次实际请求 ↔ 下一次预估）按同一种序列化排出来，用
// `SideBySideDiff`（行级 LCS + 折叠未变区域 + 行号 + ± 底色）直接比 —— VS Code 并排 diff 的形态。
//
// 显示成 YAML（`yamlOfRawBody`：多行 system 接成子节点、键序不变）而不是紧凑 JSON 单行：
// 每个字段 / 每条消息一行，diff 才看得出「改了哪几行」（`system` 里的多行不再是一整行转义串）。

import * as React from 'react';

import type { NextRequestPreview } from '@diy-agent/protocol';

import { diy2 } from '../store';
import { yamlOfRawBody } from '../lib/raw-yaml';
import { SideBySideDiff } from './CodePane';

export function NextRequestView({ chatId }: { chatId: string }): React.JSX.Element {
    const [data, setData] = React.useState<NextRequestPreview | undefined>(undefined);
    const [error, setError] = React.useState<string | undefined>(undefined);
    const [tick, setTick] = React.useState(0);

    React.useEffect(() => {
        let alive = true;
        void diy2.chat
            .nextRequest(chatId)
            .then((preview) => {
                if (!alive) return;
                setData(preview);
                setError(undefined);
            })
            .catch((cause: unknown) => {
                if (alive) setError(cause instanceof Error ? cause.message : String(cause));
            });
        return () => {
            alive = false;
        };
    }, [chatId, tick]);

    // 正在跑一轮时浅轮询（预览当前轮下一步）；空闲时打开/切回 tab 才拉一次
    React.useEffect(() => {
        if (data?.running !== true) return;
        const timer = setInterval(() => setTick((value) => value + 1), 3000);
        return () => clearInterval(timer);
    }, [data?.running]);

    const texts = React.useMemo(() => {
        if (data === undefined) return undefined;
        return {
            before: data.previous === undefined ? '' : yamlOfRawBody(data.previous.text),
            after: yamlOfRawBody(data.next.text),
        };
    }, [data]);

    if (error !== undefined) {
        return <div className="p-3 text-xs text-destructive">{error}</div>;
    }
    if (data === undefined || texts === undefined) {
        return <div className="p-3 text-xs text-muted-foreground">读取中…</div>;
    }
    return (
        <div className="flex min-h-0 flex-1 flex-col p-2">
            <SideBySideDiff before={texts.before} after={texts.after} height="min-h-0 flex-1" />
        </div>
    );
}
