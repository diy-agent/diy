// ArtifactRow.tsx —— 产物的一行（2026-11-29：需求详情与「目标」页的任务级产物面板共用）。
//
// 抽出来的原因有两个：
//   1. **能点性判断只有一份**（`artifactHref`）：仓库相对路径要补 `/repo/` 前缀，`file://` 干脆不给链接
//      —— 用户报「产物链接无法点击」就是这两类地址。
//   2. 两处渲染原先是复制粘贴：左边详情一套、顶部面板一套，改一处忘一处。
import * as React from 'react';

import type { RequirementArtifact } from '@diy-agent/chat-transport-rpc';

import { artifactHref } from '../artifactLink';

/** 产物种类的一个字标签（列表里宽度固定，免得标题随种类左右跳） */
export function kindLabel(kind: RequirementArtifact['kind']): string {
    switch (kind) {
        case 'service':
            return '服务';
        case 'doc':
            return '文档';
        case 'evidence':
            return '证据';
        case 'image':
            return '图';
        case 'report':
            return '报告';
        default:
            return '链接';
    }
}

export function ArtifactRow({ artifact }: { artifact: RequirementArtifact }): React.JSX.Element {
    const href = artifactHref(artifact.url);
    const gone = artifact.status === 'gone';
    // 优先显示**短描述**（title）；没写就退回从地址截出来的文件名（label）
    const label = artifact.title !== '' ? artifact.title : artifact.label === '' ? artifact.url : artifact.label;
    const base = `min-w-0 flex-1 truncate text-[11px] ${gone ? 'text-muted-foreground line-through' : ''}`;

    return (
        <div className="flex items-baseline gap-1.5 py-0.5">
            <span className="w-8 shrink-0 text-[10px] text-muted-foreground">{kindLabel(artifact.kind)}</span>
            {href === null ? (
                // 本机文件（file://）：浏览器不许从 http 页面打开它 —— 给文字 + 复制，不给假链接
                <span
                    className={`${base} text-muted-foreground`}
                    title={`${artifact.url}（本机文件，浏览器打不开；要看得用编辑器或终端）`}
                >
                    {label}
                </span>
            ) : (
                <a
                    href={href}
                    target="_blank"
                    rel="noreferrer"
                    className={`${base} ${gone ? '' : 'text-sky-600 hover:underline'}`}
                    title={artifact.url}
                >
                    {label}
                </a>
            )}
            {artifact.requirementId !== '' && artifact.requirementTitle !== '' && (
                <span
                    className="shrink-0 max-w-[160px] truncate rounded border border-border px-1 text-[10px] text-muted-foreground"
                    title={`属于：${artifact.requirementTitle}`}
                >
                    {artifact.requirementTitle}
                </span>
            )}
            {gone && <span className="shrink-0 text-[10px] text-muted-foreground">已失效</span>}
            {href === null && <span className="shrink-0 text-[10px] text-muted-foreground/70">本机文件</span>}
        </div>
    );
}
