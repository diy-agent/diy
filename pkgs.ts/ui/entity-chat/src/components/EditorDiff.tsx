// EditorDiff —— 公共「编辑器文本对比」组件（u59）。
//
// 一份 VS Code 式的并排文本 diff（`SideBySideDiff`）+ 可选的按层次折叠（右上角「展开 N/M」）
// + 右侧放大切换（「只看右侧」/「并排对比」）。两个调用方共用这一份：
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

import { yamlMaxDepth, yamlOfRawBody } from '../lib/raw-yaml';
import { CodePane, SideBySideDiff } from './CodePane';

/**
 * 内容怎么排成编辑器文本 / 怎么按层次折叠。
 *
 * 给了 `depthOf` 才出「展开 N/M」按钮（层次折叠按 YAML 缩进：2 空格一层）；
 * 不给 = 只做普通行 diff。
 */
export interface EditorDiffFormat {
    /** 原文 → 编辑器文本（如请求体 JSON 排成 YAML 形状） */
    format: (raw: string) => string;
    /** 显示文本的最大层次（0 = 不提供层次折叠） */
    depthOf?: (text: string) => number;
    /** 编辑器语言（缺省纯文本；yaml 开启 YAML 高亮） */
    language?: 'yaml';
}

/** 请求全文的统一排版：JSON → YAML 形状（内部 YAML 接成子节点）+ 按缩进层次折叠 */
export const YAML_DIFF_FORMAT: EditorDiffFormat = {
    format: yamlOfRawBody,
    depthOf: yamlMaxDepth,
    language: 'yaml',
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
    /** 折叠未变长段（缺省 true；「下次请求」要看上下文全文，传 false） */
    collapseUnchanged?: boolean;
}

export function EditorDiff({
    before,
    after,
    format = IDENTITY_FORMAT,
    height = 'min-h-0 flex-1',
    empty = '（没有正文）',
    collapseUnchanged = true,
}: EditorDiffProps): React.JSX.Element {
    const texts = React.useMemo(
        () => ({
            before: before === undefined ? undefined : format.format(before),
            after: after === undefined ? undefined : format.format(after),
        }),
        [before, after, format],
    );
    const maxDepth = React.useMemo(() => {
        if (format.depthOf === undefined) return 0;
        return Math.max(
            texts.before === undefined ? 0 : format.depthOf(texts.before),
            texts.after === undefined ? 0 : format.depthOf(texts.after),
        );
    }, [texts, format]);
    /** 展开到第几层（`undefined` = 全展开）；按钮循环 0 → 1 → … → max → 0 */
    const [level, setLevel] = React.useState<number | undefined>(undefined);
    /** 只看右侧新内容（全宽、保留 diff 高亮），可切回左右并排 */
    const [rightOnly, setRightOnly] = React.useState(false);
    // 换了一对文本就回到全展开（否则会拿着上一对的折叠层数）
    React.useEffect(() => {
        setLevel(undefined);
    }, [texts]);
    const activeLevel = level === undefined ? maxDepth : Math.min(level, maxDepth);
    // 层次折叠交给显示组件（只折起更深层、不删行，可逐行点折叠标展开）；这里只传层级
    const foldLevel = maxDepth > 0 ? activeLevel : undefined;
    const yamlMode = format.language === 'yaml';

    if (texts.after === undefined) {
        return <div className="py-1 text-xs text-muted-foreground">{empty}</div>;
    }
    const toolbarButton =
        'rounded border border-border bg-background/90 px-1.5 py-0.5 text-xs text-muted-foreground shadow-sm hover:text-foreground';
    return (
        <div className={`relative flex min-h-0 flex-col ${height}`}>
            <div className="absolute right-4 top-4 z-10 flex items-center gap-1">
                {maxDepth > 0 ? (
                    <button
                        type="button"
                        onClick={() => {
                            setLevel(activeLevel >= maxDepth ? 0 : activeLevel + 1);
                        }}
                        title="折叠 / 展开层次：点击展开下一层，到头后归零重新展开"
                        className={`${toolbarButton} tabular-nums`}
                    >
                        展开 {String(activeLevel)}/{String(maxDepth)}
                    </button>
                ) : null}
                {texts.before === undefined ? null : (
                    <button
                        type="button"
                        onClick={() => setRightOnly((value) => !value)}
                        title={
                            rightOnly
                                ? '回到左右并排比较（旧内容 ↔ 新内容）'
                                : '只看右侧新内容（放大为全宽，保留 diff 高亮）'
                        }
                        className={toolbarButton}
                    >
                        {rightOnly ? '并排对比' : '只看右侧'}
                    </button>
                )}
            </div>
            {texts.before === undefined ? (
                <CodePane
                    text={texts.after}
                    empty={empty}
                    height="min-h-0 flex-1"
                    foldLevel={foldLevel}
                    yaml={yamlMode}
                />
            ) : (
                <SideBySideDiff
                    before={texts.before}
                    after={texts.after}
                    height="min-h-0 flex-1"
                    foldLevel={foldLevel}
                    yaml={yamlMode}
                    rightOnly={rightOnly}
                    collapseUnchanged={collapseUnchanged}
                />
            )}
        </div>
    );
}
