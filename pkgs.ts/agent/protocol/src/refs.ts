// refs.ts —— 统一引用记号（2026-12-22 用户裁：只有一种形式 `[显示快照](ref:<type>:<id>)`）
//
// 写时唯一形式：`[显示快照](ref:<type>:<id>)`
//   · type = 概念类型：`task` / `project` / `global` / `workitem` / `skill` / `gh` / `path`
//     （任务 / 项目 / 全局是 Chat 概念类型，**不是独立的 bot** —— 每个 bot 都附属于某个概念）
//   · id = 实体 id：task/project/global = chat id；workitem/batch = 账本 id；skill = 技能名；
//     gh = PR/issue 号；path = 仓库相对路径。id 里含 `:` 等字符时 encodeURIComponent（解码时还原）
//   · `[]` 里是显示快照（只给人读）；渲染 / 悬停 / 导航 / 数据一律按 type+id 现查
//
// 读时兼容全部旧写法（历史消息不迁移）：
//   · 旧 md 链接：`mention:task:<id>` / `mention:project:<id>` / `mention:<n>` / `workitem:<id>`
//     （以及 remark 插件的中间产物 `task:<n>` / `goal:<n>` / `gh:<n>` / `path:<s>`）
//   · 裸文本：`#W3`（WorkItem 现行；旧 `#R3` / `u3` 仍认）、`t23`（任务）、`@1`（任务提及）、
//     `PR #787` / `gh#787` / `#962`（GitHub）、`/skill:<名>`（技能）、仓库路径（docs/x.md 等 6 个前缀）
//
// 本包只做识别与构造（纯函数、无 UI / 无 IO）；数据解析与渲染在各自层。

/** 统一引用的概念类型（task/project/global = Chat 概念） */
export type RefType = 'task' | 'project' | 'global' | 'workitem' | 'skill' | 'gh' | 'path';

const REF_TYPES: ReadonlySet<string> = new Set([
    'task',
    'project',
    'global',
    'workitem',
    'skill',
    'gh',
    'path',
]);

export function isRefType(type: string): type is RefType {
    return REF_TYPES.has(type);
}

/**
 * WorkItem 跨 Work 引用的 id 组合方式（#312 u4）：`<workId>::<workItemId>`。
 *
 * 为什么：`work_items` 的主键是 `(work_id, id)` —— `u1` 这类 id 在库里有 200+ 个重复
 * （每个 Work 自己从 u1 开始编）。旧的裸 `workitem:<id>` 只在「当前房 = 那个 Work」时
 * 有意义；支持 `#312.1` 跨 Work 引用后，id 必须能唯一定位到 Work。
 */
export const WORKITEM_REF_SEP = '::';

export function workItemRefIdOf(workId: string, workItemId: string): string {
    return `${workId}${WORKITEM_REF_SEP}${workItemId}`;
}

/** 解析 `workItemRefIdOf` 的产物；不是组合 id（老引用 / 裸 id）返回 undefined */
export function parseWorkItemRefId(raw: string): { workId: string; workItemId: string } | undefined {
    const at = raw.lastIndexOf(WORKITEM_REF_SEP);
    if (at <= 0) return undefined;
    const workId = raw.slice(0, at);
    const workItemId = raw.slice(at + WORKITEM_REF_SEP.length);
    return workId === '' || workItemId === '' ? undefined : { workId, workItemId };
}

/** 一条正文引用记号（渲染 / 解析共用） */
export interface RefToken {
    readonly type: RefType;
    /**
     * 实体 id（`ref:` 链接、旧 `workitem:` / `mention:task:` 链接、skill / gh / path 都有）；
     * 裸号写法（`t23` / `#W3` / `#B2` / `@1` / `mention:12`）只有 `number`、没有 id。
     */
    readonly id?: string;
    /** 裸号（任务号 / WorkItem号 / 批号 / PR 号） */
    readonly number?: number;
    /** 显示文本：md 链接的 `[]`；裸文本 = 原文 */
    readonly label: string;
    /** 原文里整段记号（含 md 语法） */
    readonly text: string;
    /** 在原文里的起始下标 */
    readonly index: number;
    /** 来源：新 `ref:` 链接 / 旧 md 链接 / 旧裸文本 */
    readonly via: 'ref' | 'legacy-link' | 'legacy-text';
}

/**
 * 统一引用记号的**结构化数据**（消息落库 `item.data.refs` / 模型信封 `chat[].refs`）。
 * 快照字段按 type 用：title/status（task/project/workitem/batch）、number（task/workitem/batch/gh）、
 * workitem（WorkItem首行）、desc/path/content/source（skill）、path（path）。
 */
export interface ChatRef {
    readonly type: RefType;
    /** 实体 id（裸号写法解析后也归成实体 id；settle 不了的引用不进这个数组） */
    readonly id: string;
    /** 显示快照（`[显示]` 里那个） */
    readonly label: string;
    readonly number?: number;
    readonly title?: string;
    readonly status?: string;
    readonly workitem?: string;
    readonly desc?: string;
    readonly path?: string;
    readonly content?: string;
    readonly source?: string;
}

function safeDecode(raw: string): string {
    try {
        return decodeURIComponent(raw);
    } catch {
        return raw;
    }
}

/**
 * 构造统一引用链接：`[显示快照](ref:<type>:<id>)`。
 * 显示文本里的 `]` / 换行剥掉（避免把 markdown 链接破坏掉）；缺省用 id。
 */
export function refLinkOf(type: RefType, id: string, label?: string): string {
    const clean = (label ?? '').replace(/[\]\n]/g, ' ').trim();
    return `[${clean === '' ? id : clean}](ref:${type}:${encodeURIComponent(id)})`;
}

/** 只扫新形式 `[显示](ref:<type>:<id>)`（按出现顺序） */
export function refLinkTokensOf(text: string): RefToken[] {
    const out: RefToken[] = [];
    for (const match of text.matchAll(/\[([^\]\n]*)\]\(ref:([a-z]+):([^)\s]+)\)/g)) {
        const type = match[2] ?? '';
        if (!isRefType(type)) continue;
        out.push({
            type,
            id: safeDecode(match[3] ?? ''),
            label: match[1] ?? '',
            text: match[0],
            index: match.index ?? 0,
            via: 'ref',
        });
    }
    return out;
}

/** 解析一个 md 链接的 url（含新 `ref:` 与旧 scheme） */
function parseRefLinkUrl(
    url: string,
): { type: RefType; id?: string; number?: number; via: 'ref' | 'legacy-link' } | undefined {
    if (url.startsWith('ref:')) {
        const rest = url.slice('ref:'.length);
        const sep = rest.indexOf(':');
        if (sep <= 0) return undefined;
        const type = rest.slice(0, sep);
        const rawId = rest.slice(sep + 1);
        if (!isRefType(type) || rawId === '' || /\s/.test(rawId)) return undefined;
        return { type, id: safeDecode(rawId), via: 'ref' };
    }
    // 旧 mention 链接：`mention:task:<id>` / `mention:project:<id>` / `mention:<n>`（老 `@1`）
    const mention = /^mention:(task|project):([^)\s]+)$/.exec(url);
    if (mention !== null) {
        return { type: mention[1] as RefType, id: safeDecode(mention[2] ?? ''), via: 'legacy-link' };
    }
    const mentionNumber = /^mention:(\d{1,6})$/.exec(url);
    if (mentionNumber !== null) {
        return { type: 'task', number: Number(mentionNumber[1]), via: 'legacy-link' };
    }
    // 旧WorkItem链接：`workitem:<id>`
    const workitem = /^workitem:(.+)$/.exec(url);
    if (workitem !== null) {
        return { type: 'workitem', id: safeDecode(workitem[1] ?? ''), via: 'legacy-link' };
    }
    // remark 插件的中间产物（原文一般没有，保险认一下；批 ref 2026-12-28 随批退役）
    const internal = /^(task|goal|gh|path):(.+)$/.exec(url);
    if (internal === null) return undefined;
    const kind = internal[1] ?? '';
    const value = internal[2] ?? '';
    if (kind === 'path') return { type: 'path', id: value, via: 'legacy-link' };
    if (kind === 'gh') return { type: 'gh', id: value, via: 'legacy-link' };
    return { type: kind === 'goal' ? 'workitem' : (kind as RefType), number: Number(value), via: 'legacy-link' };
}

interface BareMatch {
    type: RefType;
    id?: string;
    number?: number;
    length: number;
}

/**
 * 裸文本引用（旧写法 / 手打简写）从 `pos` 起识别一条；不命中返回 undefined。
 *
 * 顺序与边界照抄旧实现（entity-chat 的 citationRefs.matchAt + SkillCitation 的 SKILL_TOKEN_SOURCE）：
 * PR > 路径 > WorkItem（#W3 / 旧 #R3、u41）> 任务（t23）> 任务提及（@1）> GitHub（#962）> 技能（/skill:<名>）。
 */
function matchBareRefAt(text: string, pos: number): BareMatch | undefined {
    const rest = text.slice(pos);
    const prev = text[pos - 1] ?? '';

    // ① GitHub PR：`PR #787` / `Gh #787` / `gh#787`
    const pr = /^(?:PR|Gh|GH|gh)\s?#(\d{1,6})(?!\d)/.exec(rest);
    if (pr !== null && !/[A-Za-z0-9]/.test(prev)) {
        return { type: 'gh', id: pr[1] ?? '', length: pr[0].length };
    }

    // ② 仓库路径：`docs/…` / `pkgs.ts/…` / `apps/…`（必须有扩展名，减少误伤）
    const path =
        /^((?:docs|pkgs\.ts|apps|scripts|pkgs|hosts|packages)\/(?:[\w.@-]+\/)*[\w.@-]+\.[A-Za-z0-9]+)/.exec(rest);
    if (path !== null && !/[\w/]/.test(prev)) {
        return { type: 'path', id: path[1] ?? '', length: (path[1] ?? '').length };
    }

    // ③ WorkItem 号：`#W3`（现行；2026-12-27 requirement→WorkItem 改名）/ `#R3` / `u41`（旧写法，仍认）
    const reqRef = /^#W(\d{1,6})(?![\w])/.exec(rest);
    if (reqRef !== null && !/[A-Za-z0-9_#/]/.test(prev)) {
        return { type: 'workitem', number: Number(reqRef[1]), length: reqRef[0].length };
    }
    const reqLegacyRef = /^#R(\d{1,6})(?![\w])/.exec(rest);
    if (reqLegacyRef !== null && !/[A-Za-z0-9_#/]/.test(prev)) {
        return { type: 'workitem', number: Number(reqLegacyRef[1]), length: reqLegacyRef[0].length };
    }
    const reqLegacy = /^u(\d{1,6})(?![\w])/.exec(rest);
    if (reqLegacy !== null && !/[A-Za-z0-9_]/.test(prev)) {
        return { type: 'workitem', number: Number(reqLegacy[1]), length: reqLegacy[0].length };
    }

    // ④ 任务号：`t23`
    const work = /^t(\d{1,6})(?![\w])/.exec(rest);
    if (work !== null && !/[A-Za-z0-9_]/.test(prev)) {
        return { type: 'task', number: Number(work[1]), length: work[0].length };
    }

    // ④b 任务提及：`@1`（旧写法）
    const mention = /^@(\d{1,6})(?![0-9A-Za-z_])/.exec(rest);
    if (mention !== null && !/[A-Za-z0-9_.@]/.test(prev)) {
        return { type: 'task', number: Number(mention[1]), length: mention[0].length };
    }

    // ⑤ 裸 `#962` → GitHub PR / issue（`#` 留给 GitHub 惯例）
    const gh = /^#(\d{1,6})(?!\d)/.exec(rest);
    if (gh !== null && !/[\w#/]/.test(prev)) {
        return { type: 'gh', id: gh[1] ?? '', length: gh[0].length };
    }

    // ⑥ 技能：`/skill:<名>` / `/skills:<名>`
    const skill = /^\/skills?:([A-Za-z0-9_.-]+)/.exec(rest);
    if (skill !== null && !/[A-Za-z0-9_/:.-]/.test(prev)) {
        return { type: 'skill', id: skill[1] ?? '', length: skill[0].length };
    }

    return undefined;
}

/**
 * 扫出正文里的全部引用记号（按出现顺序）：
 *   · 新 `[显示](ref:<type>:<id>)` 链接（via=ref）
 *   · 旧 md 链接（via=legacy-link）
 *   · 旧裸文本 / 手打简写（via=legacy-text；落在 md 链接内部的跳过，如 label 里的 `@1`）
 */
export function refTokensOf(text: string): RefToken[] {
    const tokens: RefToken[] = [];
    const spans: Array<[number, number]> = [];

    // 1) md 链接
    for (const match of text.matchAll(/\[([^\]\n]*)\]\(([^)\n]+)\)/g)) {
        const url = match[2] ?? '';
        const parsed = parseRefLinkUrl(url);
        if (parsed === undefined) continue;
        const index = match.index ?? 0;
        const token: RefToken = {
            type: parsed.type,
            ...(parsed.id === undefined ? {} : { id: parsed.id }),
            ...(parsed.number === undefined ? {} : { number: parsed.number }),
            label: match[1] ?? '',
            text: match[0],
            index,
            via: parsed.via,
        };
        tokens.push(token);
        spans.push([index, index + match[0].length]);
    }

    // 2) 裸文本（跳过落在 md 链接里的部分）
    const insideLink = (pos: number): boolean => spans.some(([from, to]) => pos >= from && pos < to);
    let pos = 0;
    while (pos < text.length) {
        if (insideLink(pos)) {
            pos += 1;
            continue;
        }
        const hit = matchBareRefAt(text, pos);
        if (hit === undefined) {
            pos += 1;
            continue;
        }
        tokens.push({
            type: hit.type,
            ...(hit.id === undefined ? {} : { id: hit.id }),
            ...(hit.number === undefined ? {} : { number: hit.number }),
            label: text.slice(pos, pos + hit.length),
            text: text.slice(pos, pos + hit.length),
            index: pos,
            via: 'legacy-text',
        });
        pos += hit.length;
    }

    tokens.sort((left, right) => left.index - right.index);
    return tokens;
}
