// mermaidNormalize —— ` ```mermaid ` 源码的常见语法坑兜底修补。

/**
 * 常见语法坑：`subgraph` 标题含括号等特殊字符时 mermaid 直接词法报错，
 * 必须加引号（`subgraph 保持不变（核心不动）` → `subgraph "保持不变（核心不动）"`）。
 * 只在原样渲染失败时才重试（见 MermaidBlock 的 renderMermaid），不动本来合法的写法。
 */
export function normalizeMermaid(code: string): string {
    return code.replace(/^([ \t]*subgraph[ \t]+)(.+?)[ \t]*$/gm, (line, head: string, title: string) => {
        if (/^".*"$/.test(title)) return line;
        if (!/[（）()[\]【】]/.test(title)) return line;
        return `${head}"${title.replaceAll('"', "'")}"`;
    });
}
