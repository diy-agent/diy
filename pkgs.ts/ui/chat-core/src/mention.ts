// mention.ts —— @ 提及的纯逻辑（surface 无关）。
//
// 两个表面必须给出同样的候选、同样的补全结果，所以查询解析/过滤/补全只写一遍。
// 键盘选择（↑↓/Enter/Esc）由各表面用自己的输入框实现，规则一致。

import type { Bot } from './types';

/** 提及富文本记号的编解码（`[显示](mention:<type>:<id>)`）—— 唯一实现在 protocol，这里转手给 UI 包 */
export {
    mentionLinkOf,
    mentionLinkTokensOf,
    stripMentionLinks,
    type MentionKind,
    type MentionLinkToken,
} from '@diy-agent/protocol';

/** 统一引用记号的编解码（u92）：`[显示](ref:<type>:<id>)` —— 唯一实现在 protocol，这里转手给 UI 包 */
export { isRefType, refLinkOf, refTokensOf, type RefToken, type RefType } from '@diy-agent/protocol';

export interface MentionCandidate {
    id: string;
    /** 显示 / 补全用的名字（bot：名字；task：任务号字符串） */
    name: string;
    color?: string;
    isOwner: boolean;
    /**
     * 候选类别：缺省 = bot（老调用方不用改）。
     * task = 任务候选（2026-12-20 u32）；project = 项目候选（u40：@ 候选覆盖全部任务 / 项目 bot）。
     */
    kind?: 'bot' | 'task' | 'project' | 'global' | 'workitem' | 'batch';
    /** 任务候选：编号（`chat.data.number`） */
    number?: number;
    /** 任务候选：标题 */
    title?: string;
    /** 任务候选：状态（open / closed） */
    status?: string;
    /**
     * 项目候选：目录（u97）。**只在项目重名时装** —— 两个同名项目在 @ 列表里本来
     * 长得一模一样，靠目录区分（显示、搜索、插入的 chip 文本都带上它）。
     */
    dir?: string;
    /**
     * 面包屑上层（2026-12-22 批 31 修改要求：`@` 显示 项目-任务，`#` 显示 批-WorkItem）：
     *   · task：所属项目名（如 `diy`）
     *   · workitem：所在批号数字串（如 `31` → `#B31`）
     * 没有就不显示上层。
     */
    parent?: string;
}

/** 当前正在输入的 @ 查询；不在 mention 状态返回 null。规则：行首或空白后的 @，且其后无空白 */
export function mentionQuery(text: string): string | null {
    const match = /(^|\s)@([^\s@]*)$/.exec(text);
    return match === null ? null : (match[2] ?? '');
}

/** 当前正在输入的 `#` 引用查询（任务 / WorkItem / 批）；不在 # 状态返回 null。规则同 `@` */
export function refQuery(text: string): string | null {
    const match = /(^|\s)#([^\s#]*)$/.exec(text);
    return match === null ? null : (match[2] ?? '');
}

/**
 * 候选过滤：空查询返回全部。
 *   · bot / project —— 名字子串匹配（不区分大小写）
 *   · task —— 任务号或标题子串匹配（允许写成 `@23` / `#23`，比较前剥掉前导 @ / #）
 */
export function filterMentionCandidates(candidates: readonly MentionCandidate[], query: string): MentionCandidate[] {
    const lower = query.toLowerCase();
    if (lower === '') return [...candidates];
    const bare = lower.replace(/^[#@]/, '');
    return candidates.filter((candidate) => {
        // 重名项目的目录也当搜索键（u97）：@ 列表里可以直接敲路径片段挑
        if (candidate.dir !== undefined && candidate.dir !== '') {
            const dir = candidate.dir.toLowerCase();
            if (dir.includes(lower) || dir.includes(bare)) return true;
        }
        if (candidate.kind === 'task') {
            const number = candidate.number === undefined ? '' : String(candidate.number);
            const title = (candidate.title ?? '').toLowerCase();
            // 面包屑（项目-任务）也当搜索键：2026-12-22 批 31 修改要求
            const crumb =
                candidate.parent === undefined || candidate.parent === ''
                    ? ''
                    : `${candidate.parent}-${candidate.title ?? ''}`.toLowerCase();
            return (
                number.includes(bare) ||
                title.includes(lower) ||
                (bare !== '' && title.includes(bare)) ||
                (crumb !== '' && (crumb.includes(lower) || (bare !== '' && crumb.includes(bare))))
            );
        }
        if (candidate.kind === 'workitem' || candidate.kind === 'batch') {
            // 2026-12-22 批 31 修改要求：`#W89` / `#D89` / `#B31` 这种带字母的写法也能搜到
            const number = candidate.number === undefined ? candidate.name : String(candidate.number);
            const prefixes = candidate.kind === 'workitem' ? ['w', 'r', 'd', 'u'] : ['b'];
            const keys = [number, ...prefixes.map((prefix) => `${prefix}${number}`), (candidate.title ?? '').toLowerCase()];
            if (candidate.kind === 'workitem' && candidate.parent !== undefined && candidate.parent !== '') {
                keys.push(`${candidate.parent}-${number}`);
            }
            return keys.some((key) => key !== '' && (key.includes(bare) || key.includes(lower)));
        }
        const name = candidate.name.toLowerCase();
        const title = (candidate.title ?? '').toLowerCase();
        return name.includes(lower) || title.includes(lower) || (bare !== '' && title.includes(bare));
    });
}

/** 把末尾的 @query 替换成 @name （补一个空格） */
export function completeMention(text: string, name: string): string {
    return text.replace(/@([^\s@]*)$/, `@${name} `);
}

/** 取消 mention（删掉末尾的 @query） */
export function dismissMention(text: string): string {
    return text.replace(/@([^\s@]*)$/, '');
}

/**
 * 候选在输入框 / 正文里显示的文本（u95 统一显示规范；2026-12-22 批 31 修改要求加面包屑）：
 *   · 任务：有项目（parent）时 `项目-任务名`（没标题退 `项目-@号`），否则 `@12`
 *   · WorkItem：所在批 + WorkItem号 `#B31-#W89`（不在批里只显示 `#W3`）
 *   · 批：`#B2`
 *   · 项目 / bot：`@名字`
 */
export function mentionLabelOf(
    candidate: Pick<MentionCandidate, 'kind' | 'name' | 'number' | 'title' | 'parent' | 'dir'>,
): string {
    if (candidate.kind === 'task') {
        const parent = candidate.parent ?? '';
        if (parent !== '') {
            const title = (candidate.title ?? '').trim();
            return title === ''
                ? `${parent}-@${candidate.number === undefined ? candidate.name : String(candidate.number)}`
                : `${parent}-${title}`;
        }
        return candidate.number === undefined ? `@${candidate.name}` : `@${candidate.number}`;
    }
    if (candidate.kind === 'workitem') {
        const number = candidate.number === undefined ? candidate.name : String(candidate.number);
        const own = `#W${number}`;
        return candidate.parent !== undefined && candidate.parent !== '' ? `#B${candidate.parent}-${own}` : own;
    }
    if (candidate.kind === 'batch') return candidate.number === undefined ? `#B${candidate.name}` : `#B${candidate.number}`;
    if (candidate.kind === 'project' && candidate.dir !== undefined && candidate.dir !== '') {
        // 同名项目：chip 文本带目录，不然消息里只看到两个一样的 `@diy`
        return `@${candidate.name}（${candidate.dir}）`;
    }
    return `@${candidate.name}`;
}

/** ↑↓ 循环移动选中项 */
export function moveActive(active: number, delta: number, length: number): number {
    if (length <= 0) return 0;
    return (active + delta + length) % length;
}

/** 实体参与者 → 候选（第一个是 owner） */
export function mentionCandidatesOf(botIds: readonly string[], bots: Record<string, Bot>): MentionCandidate[] {
    const list = botIds
        .map((id, index): MentionCandidate | undefined => {
            const bot = bots[id];
            return bot === undefined
                ? undefined
                : { id: bot.id, name: bot.name, color: bot.color, isOwner: index === 0 };
        })
        .filter((candidate): candidate is MentionCandidate => candidate !== undefined);
    /*
     * **@all 是虚拟选项**（2026-12-05 用户：「@all 没有被列出，请列出这个特殊的虚拟选项」）：
     * 它不是成员，路由层单独认（chat.ts 的 route：`@all` → 全员）。
     * 放最后一个，id 用 `all` —— 发送时插进文本的是 `@all`，解析按名字走。
     */
    if (list.length > 1) {
        list.push({ id: 'all', name: 'all', color: '#a1a1aa', isOwner: false });
    }
    return list;
}
