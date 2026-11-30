// normalizeUrls.ts —— 渲染前的「地址写法兜底」。
//
// 为什么需要它：GFM 的自动链接只认**裸的**带协议 URL。模型（或人）一旦把地址裹进
// `**…**` / `_…_` / 反引号 / 中文括号，渲染出来就是普通文字或坏链接 —— 2026-11-30 实测
// 点开是 `about:blank#blocked`，还害得人怀疑客户端。
//
// 分工：**提示词**让模型别这么写（`entity-runtime` 的 `OUTPUT_CONVENTIONS`），
// 这一层保证「就算写了也能点」。两处都做，是因为前者是概率、后者是底线。
//
// 纪律：只动**行内**的地址；代码块（``` 围起来的）原样保留 —— 那里的地址通常是给人看的
// 示例，改成裸的反而破坏说明；行内代码里的纯 URL 例外（它就是一个地址，包着反引号点不开）。

const URL = /https?:\/\/[^\s<>"'）)】」]+/g;

/**
 * 包着地址的「包装」：整段只留地址。
 *
 * **故意不支持 `__…__` / `_…_`**：下划线是 URL 里的常见字符（我们自己就有
 * `/__chaos/ui`），按强调去剥会把地址切坏 —— 实测一次就把 `…/__chaos/ui` 变成了
 * `…/chaos/ui__`。GitHub 对「词内下划线」本来也不当强调，这条放弃没有损失。
 */
const WRAPPED = [
    /\*\*(https?:\/\/[^\s*]+)\*\*/g, // **http://…**
    /\*(https?:\/\/[^\s*]+)\*/g, // *http://…*
    /`(https?:\/\/[^`]+)`/g, // `http://…`
    // 中文括号 / 全角引号包住：只留地址（留着括号会让自动链接断在括号上）
    /（\s*(https?:\/\/[^\s）]+)\s*）/g,
    /[「『]\s*(https?:\/\/[^\s」』]+)\s*[」』]/g,
];

/**
 * 把行内地址的「坏写法」规范化成裸 URL。纯函数，便于单测。
 *
 * 逐行处理并跟踪代码块状态：``` 之间的内容一个字节都不动。
 */
export function normalizeUrls(text: string): string {
    if (!text.includes('http')) return text;
    let fenced = false;
    const out = text.split('\n').map((line) => {
        if (line.trimStart().startsWith('```')) {
            fenced = !fenced;
            return line;
        }
        if (fenced) return line;
        let next = line;
        for (const pattern of WRAPPED) next = next.replace(pattern, '$1');
        return next;
    });
    return out.join('\n');
}

/** 这段话里有没有「裹起来」的地址（给测试与将来的度量用） */
export function hasWrappedUrl(text: string): boolean {
    return WRAPPED.some((pattern) => {
        pattern.lastIndex = 0;
        return pattern.test(text);
    });
}

// 导出的正则只给测试看，别在别处复用（复用会把 lastIndex 状态带出去）
export const __urlPattern = URL;
