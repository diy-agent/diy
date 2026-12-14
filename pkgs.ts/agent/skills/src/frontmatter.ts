// frontmatter.ts —— 读 SKILL.md 头部的 yaml（只取扁平字符串字段）。
//
// 从 index.ts 拆出来是为了让 catalog.ts 能用它而不反向依赖 index（index 要 re-export catalog）。

/**
 * 读 yaml 头（`---` 之间的 `key: value`）。
 *
 * 为什么手写而不引 yaml 库：这里只需要几个**扁平字符串**字段，
 * 而 SKILL.md 的 description 常见写成 `>-`（折叠）或 `|`（字面）；手写能精确处理这两种，
 * 引库反而要为一个字段多带一个依赖（本包定位是零依赖纯 IO）。
 */
export function readFrontmatter(text: string): Record<string, string> {
    const out: Record<string, string> = {};
    if (!text.startsWith('---')) return out;
    const end = text.indexOf('\n---', 3);
    if (end < 0) return out;
    const lines = text.slice(3, end).split('\n');

    let key: string | null = null;
    let block: string[] = [];
    const flush = (): void => {
        if (key === null) return;
        // 折叠标量（`>-`）= 行间空格连接；字面标量（`|`）= 换行保留 —— 这里两种都收成单行，
        // 因为下游（help / system 段）要的就是一句话，多行反而占预算。
        out[key] = block
            .map((l) => l.trim())
            .filter((l) => l !== '')
            .join(' ');
        key = null;
        block = [];
    };

    for (const raw of lines) {
        const line = raw.replace(/\r$/, '');
        if (line.trim() === '') continue;
        // 缩进行 = 上一个 key 的续行
        if (/^\s+\S/.test(line)) {
            if (key !== null) block.push(line);
            continue;
        }
        flush();
        const m = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
        if (m === null) continue;
        const [, k, v] = m;
        key = k!;
        const value = (v ?? '').trim();
        // `key: >-` / `key: |` ⇒ 值在后续缩进行里
        if (value === '>' || value === '>-' || value === '|' || value === '|-') {
            block = [];
        } else {
            out[key] = value.replace(/^["']|["']$/g, '');
            key = null;
        }
    }
    flush();
    return out;
}

/**
 * 读正文（frontmatter 之后的部分）。
 *
 * `skill` 工具要用它：把正文包进 `<skill_content>` 注入，而不是把 yaml 头也塞进去。
 */
export function readBody(text: string): string {
    if (!text.startsWith('---')) return text.trim();
    const end = text.indexOf('\n---', 3);
    if (end < 0) return text.trim();
    return text.slice(text.indexOf('\n', end + 1) + 1).trim();
}
