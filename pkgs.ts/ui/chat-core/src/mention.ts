// mention.ts —— @ 提及的纯逻辑（surface 无关）。
//
// 两个表面必须给出同样的候选、同样的补全结果，所以查询解析/过滤/补全只写一遍。
// 键盘选择（↑↓/Enter/Esc）由各表面用自己的输入框实现，规则一致。

import { rankTriggerMatches, type TriggerSearchField } from './trigger-search';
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
export {
    isRefType,
    parseWorkItemRefId,
    refLinkOf,
    refTokensOf,
    workItemRefIdOf,
    type RefToken,
    type RefType,
} from '@diy-agent/protocol';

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
    kind?: 'bot' | 'task' | 'project' | 'global' | 'workitem';
    /** 任务候选：编号（`chat.data.number`） */
    number?: number;
    /** WorkItem 候选：所属 Work 的编号（`#312.1` 里的 312，Work #312 的 WorkItem #1，2027-01-01 u4） */
    workNumber?: number;
    /** WorkItem 候选：所属 Work 的标题（详情 / 搜索用） */
    workTitle?: string;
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
     * 面包屑上层：task 的所属项目名（如 `diy` → 显示「项目-任务」）。没有就不显示上层。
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
/** 候选的搜索字段：主字段（名字 / 标题 / 编号 / 别名）优先，次字段（desc）其次 */
function candidateSearchFields(candidate: MentionCandidate): TriggerSearchField[] {
    const fields: TriggerSearchField[] = [];
    const primary = (source: string, text: string | undefined): void => {
        if (text !== undefined && text.trim() !== '') fields.push({ source, text, role: 'primary' });
    };
    primary('name', candidate.name);
    primary('title', candidate.title);
    if (candidate.number !== undefined) primary('number', String(candidate.number));
    if (candidate.dir !== undefined && candidate.dir !== '') primary('dir', candidate.dir);
    // 面包屑（项目-任务）也当搜索键：2026-12-22 批 31 修改要求
    if (candidate.parent !== undefined && candidate.parent !== '') {
        primary('parent', `${candidate.parent}-${candidate.title ?? ''}`);
    }
    if (candidate.kind === 'workitem') {
        const number = candidate.number === undefined ? candidate.name : String(candidate.number);
        if (number !== '') {
            // 旧写法 `#W89` / `#R89` / `#D89` / `u89` 仍能搜到（兼容存量文本）
            for (const prefix of ['w', 'r', 'd', 'u']) primary('alias', `${prefix}${number}`);
        }
        // 新写法 `#312.1`：按「所属 Work 编号 . WorkItem 编号」搜
        if (candidate.workNumber !== undefined && candidate.number !== undefined) {
            primary('composite', `${candidate.workNumber}.${candidate.number}`);
        }
    }
    // 按描述搜（技能等有 desc 的候选）：永远排在主字段命中的后面
    const desc = (candidate as { desc?: unknown }).desc;
    if (typeof desc === 'string' && desc !== '') fields.push({ source: 'desc', text: desc, role: 'secondary' });
    return fields;
}

/**
 * 候选过滤（统一搜索算法，见 trigger-search.ts）：空查询返回全部；主字段优先、desc 其次，按档位排序。
 *   · bot / project —— 名字子串匹配（不区分大小写）
 *   · task —— 任务号 / 标题（`@23` / `#23` 都行：查询会去掉开头的一个 @ / #）
 *   · workitem —— `#312.1` / `#W89` / `u89` / 标题
 */
export function filterMentionCandidates(candidates: readonly MentionCandidate[], query: string): MentionCandidate[] {
    return rankTriggerMatches(candidates, query, candidateSearchFields).map((entry) => entry.item);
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
        return `#W${number}`;
    }
    if (candidate.kind === 'project' && candidate.dir !== undefined && candidate.dir !== '') {
        // 同名项目：chip 文本带目录，不然消息里只看到两个一样的 `@diy`
        return `@${candidate.name}（${candidate.dir}）`;
    }
    return `@${candidate.name}`;
}

/**
 * 引用（`#` 触发词）里候选的显示 / 插入文本（2027-01-01 u4）：
 *   · Work：`#312`（= 任务概念的编号）
 *   · WorkItem：`#312.1`（所属 Work 编号 . WorkItem 编号）；老候选没有 workNumber 时退回 `#W1`
 *   · 其它（项目 / 全局 / bot）：走 mentionLabelOf（`@名字`）
 */
export function refLabelOf(
    candidate: Pick<MentionCandidate, 'kind' | 'name' | 'number' | 'workNumber' | 'title' | 'parent' | 'dir'>,
): string {
    if (candidate.kind === 'workitem') {
        if (candidate.workNumber !== undefined && candidate.number !== undefined) {
            return `#${String(candidate.workNumber)}.${String(candidate.number)}`;
        }
        const number = candidate.number === undefined ? candidate.name : String(candidate.number);
        return `#W${number}`;
    }
    if (candidate.kind === 'task') {
        const number = candidate.number === undefined ? candidate.name : String(candidate.number);
        return `#${number}`;
    }
    return mentionLabelOf(candidate);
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
