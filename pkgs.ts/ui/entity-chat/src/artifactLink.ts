// artifactLink.ts —— 产物地址 → **浏览器里点得开**的地址（2026-11-29 用户：「产物链接无法点击」）
//
// 产物有三类地址，能点性完全不同：
//
// | 存的形状 | 直接塞进 `<a href>` 会怎样 | 这里怎么处理 |
// |---|---|---|
// | `http(s)://…` | 正常 | 原样 |
// | `docs/testing.md`（仓库相对） | 浏览器按**当前页面**拼 → `/chat/docs/testing.md` → 404 | 前面加 `/repo/`（服务端见 apps/diy2/server/repo-files.ts） |
// | `file:///Users/…` | 从 http 页面**打不开**（浏览器安全策略），点了没反应 | 不给链接，标「本机文件」，只能复制 |
//
// 这条判断只有一份：WorkItem详情、目标页的任务级产物面板都用它。

/** 与 `apps/diy2/server/repo-files.ts::REPO_FILE_PREFIX` 同值（两端各写一份字符串会漂） */
export const REPO_FILE_PREFIX = '/repo/';

/** `null` = 这个地址在浏览器里点不开（本机文件），调用方渲染成文字 + 说明 */
export function artifactHref(url: string): string | null {
    if (url === '') return null;
    if (url.startsWith('http://') || url.startsWith('https://')) return url;
    if (url.startsWith('file://')) return null;
    // 站内绝对路径（`/chat/…`、`/api/…`）原样
    if (url.startsWith('/')) return url;
    return REPO_FILE_PREFIX + url.replace(/^\.\//, '');
}
