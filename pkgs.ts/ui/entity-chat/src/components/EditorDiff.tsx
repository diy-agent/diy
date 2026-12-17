// EditorDiff —— 公共「编辑器文本对比」组件（u59）。
//
// 一份 VS Code 式的并排文本 diff（`SideBySideDiff`）+ 可选的按层次折叠（右上角「展开 N/M」）。
// 两个调用方共用这一份：
//   · 聊天页「下次请求」tab（预估请求全文 ↔ 上一次实际请求全文）；
//   · 执行页「模型请求」详情（本步请求全文 ↔ 上一步请求全文）。
//
// 两处数据源不同（一边是运行时预估，一边是正文仓/旧 raw 的原件），但**显示形式相同**：
// 差异只在「原文怎么排成可读文本、怎么按层折叠」这一点上 —— 通过 `format` 参数注入
// （`YAML_DIFF_FORMAT` = JSON 请求体排成 YAML 形状 + 按 2 空格缩进折叠层次）。
// 为什么参数化而不是各写一个组件：diff 的折叠未变行 / 行号 / 折行 / 折叠层次按钮
// 这些交互细节只该有一份实现，两边各写一份必然漂。
//
// 边界：只负责显示；拿数据 / 空态 / 原因文案归调用方（它们的数据源与失败原因不一样）。

import * as React from 'react';

import { foldYamlToDepth, yamlMaxDepth, yamlOfRawBody } from '../lib/raw-yaml';
import { CodePane, SideBySideDiff } from './CodePane';

/**
 * 内容怎么排成编辑器文本 / 怎么按层次折叠。
 *
 * `depthOf` / `foldTo` 成对给：不给 = 没有「展开 N/M」按钮，只做普通行 diff。
 */
export interface EditorDiffFormat {
    /** 原文 → 编辑器文本（如请求体 JSON 排成 YAML 形状） */
    format: (raw: string) => string;
    /** 显示文本的最大层次（0 = 不提供层次折叠） */
    depthOf?: (text: string) => number;
    /** 只保留缩进层次 ≤ `level` 的行 */
    foldTo?: (text: string, level: number) => string;
}

/** 请求全文的统一排版：JSON → YAML 形状（内部 YAML 接成子节点）+ 按缩进层次折叠 */
export const YAML_DIFF_FORMAT: EditorDiffFormat = {
    format: yamlOfRawBody,
    depthOf: yamlMaxDepth,
    foldTo: foldYamlToDepth,
};

const IDENTITY_FORMAT: EditorDiffFormat = { format: (raw) => raw };

export interface EditorDiffProps {
    /** 左侧（旧）原文；不给 = 没有可比的一侧，只显示右侧全文 */
    before?: string | undefined;
    /** 右侧（新）原文 */
    after?: string | undefined;
    /** 内容排版 / 层次折叠（缺省原样、不折叠） */
    format?: EditorDiffFormat;
    /** 外层高度类（缺省撑满 flex 父容器） */
    height?: string;
    /** 没有正文可显示时的空态文案 */
    empty?: string;
}

export function EditorDiff({
    before,
    after,
    format = IDENTITY_FORMAT,
    height = 'min-h-0 flex-1',
    empty = '（没有正文）',
}: EditorDiffProps): React.JSX.Element {
    const texts = React.useMemo(
        () => ({
            before: before === undefined ? undefined : format.format(before),
            after: after === undefined ? undefined : format.format(after),
        }),
        [before, after, format],
    );
    const maxDepth = React.useMemo(() => {
        if (format.depthOf === undefined || format.foldTo === undefined) return 0;
        return Math.max(
            texts.before === undefined ? 0 : format.depthOf(texts.before),
            texts.after === undefined ? 0 : format.depthOf(texts.after),
        );
    }, [texts, format]);
    /** 展开到第几层（`undefined` = 全展开）；按钮循环 0 → 1 → … → max → 0 */
    const [level, setLevel] = React.useState<number | undefined>(undefined);
    // 换了一对文本就回到全展开（否则会拿着上一对的折叠层数）
    React.useEffect(() => {
        setLevel(undefined);
    }, [texts]);
    const activeLevel = level === undefined ? maxDepth : Math.min(level, maxDepth);
    const folded = React.useMemo(() => {
        const fold = (text: string): string =>
            format.foldTo === undefined || activeLevel >= maxDepth ? text : format.foldTo(text, activeLevel);
        return {
            before: texts.before === undefined ? undefined : fold(texts.before),
            after: texts.after === undefined ? undefined : fold(texts.after),
        };
    }, [texts, activeLevel, maxDepth, format]);

    if (folded.after === undefined) {
        return <div className="py-1 text-xs text-muted-foreground">{empty}</div>;
    }
    return (
        <div className={`relative flex min-h-0 flex-col ${height}`}>
            {maxDepth > 0 ? (
                <button
                    type="button"
                    onClick={() => {
                        setLevel(activeLevel >= maxDepth ? 0 : activeLevel + 1);
                    }}
                    title="折叠 / 展开层次：点击展开下一层，到头后归零重新展开"
                    className="absolute right-4 top-4 z-10 rounded border border-border bg-background/90 px-1.5 py-0.5 text-xs tabular-nums text-muted-foreground shadow-sm hover:text-foreground"
                >
                    展开 {String(activeLevel)}/{String(maxDepth)}
                </button>
            ) : null}
            {folded.before === undefined ? (
                <CodePane text={folded.after} empty={empty} height="min-h-0 flex-1" />
            ) : (
                <SideBySideDiff before={folded.before} after={folded.after} height="min-h-0 flex-1" />
            )}
        </div>
    );
}
