// mention.ts —— @ 提及的纯逻辑（与皮肤 / 传输无关，批 18 / u58）。
//
// 从主 app 的 `@diy-agent/chat-core` mention.ts 抽出来的通用规则：输入框里 `@` 的查询解析、
// 候选过滤、补全、键盘高亮移动。diy2 的多 bot 候选与 demo 的单 bot 候选共用这一份判据，
// 皮肤（AgentComposerShadcn）只做 UI。

/** 一个可 @ 的对象（diy2 的 bot / demo 的助手…） */
export interface AgentMentionCandidate {
    id: string;
    name: string;
    /** 颜色圆点（可选） */
    color?: string;
    /** 是否 owner（菜单右侧标 owner） */
    isOwner?: boolean;
}

/** 当前正在输入的 @ 查询；不在 mention 状态返回 null。规则：行首或空白后的 @，且其后无空白 */
export function mentionQuery(text: string): string | null {
    const match = /(^|\s)@([^\s@]*)$/.exec(text);
    return match === null ? null : (match[2] ?? '');
}

/** 候选过滤：名字子串匹配（不区分大小写），空查询返回全部 */
export function filterMentionCandidates(
    candidates: readonly AgentMentionCandidate[],
    query: string,
): AgentMentionCandidate[] {
    const lower = query.toLowerCase();
    return candidates.filter((candidate) => candidate.name.toLowerCase().includes(lower));
}

/** 把末尾的 @query 替换成 @name （补一个空格） */
export function completeMention(text: string, name: string): string {
    return text.replace(/@([^\s@]*)$/, `@${name} `);
}

/** ↑↓ 循环移动选中项 */
export function moveActive(active: number, delta: number, length: number): number {
    if (length <= 0) return 0;
    return (active + delta + length) % length;
}

/** 从输入文本里解析出已 @ 的名字（只认候选里存在的名字，按出现先后去重） */
export function mentionNamesOf(text: string, candidates: readonly { name: string }[]): readonly string[] {
    const known = new Set(candidates.map((candidate) => candidate.name));
    const out: string[] = [];
    for (const match of text.matchAll(/(?:^|\s)@([^\s@,，。.]+)/g)) {
        const name = match[1];
        if (name !== undefined && known.has(name) && !out.includes(name)) out.push(name);
    }
    return out;
}
