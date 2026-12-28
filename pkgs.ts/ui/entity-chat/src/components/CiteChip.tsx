// CiteChip —— 正文引用记号渲染成的 inline citation（2026-12-10）
//
// 与 markdown/citationRefs.ts 配对：那边把 text 里 `#23` / `PR #787` / `docs/x.md`
// 拆成 `task:` / `gh:` / `path:` 的 link 节点，这里接住并画成 chip。
//
// 外观用 shadcn AI Elements 的 Inline Citation（`@diy-agent/ui-shadcn` 的
// `InlineCitation*` 一族）：Button(xs) 触发 Hover Card，不是 Badge —— 能拿键盘焦点。
//
// 三种引用的数据来源与动作：
//   · task:<n>  —— 任务号（`Chat.data.number`，见 model.ts 的 taskNumberOf）。
//                  悬停显示任务标题/状态，点击**换房间**（store 的 actions.navigate）。
//   · gh:<n>    —— 本仓的 PR（仓库固定 diy-agent/diy）。悬停给标题/链接，点击开浏览器。
//   · path:<p>  —— 仓库相对路径。悬停给完整路径与「点击复制」；宿主注册了 opener 就交给它
//                  （桌面端能开编辑器），没注册退成复制路径。

import * as React from 'react';

import { Copy, ExternalLink } from 'lucide-react';

import {
    InlineCitation,
    InlineCitationCard,
    InlineCitationCardBody,
    InlineCitationCardTrigger,
    InlineCitationSource,
} from '@diy-agent/ui-shadcn';

import { artifactHref } from '../artifactLink';
import { taskNumberOf, type Chat } from '../model';
import { actions, diy, useChats, useSelectedChat, useWorks } from '../store';
import { locateBatch, locateTask, locateWorkItem } from '../workItemLocate';

/** 路径引用的宿主动作：桌面端可以开编辑器；没注册时退成复制（见头注） */
export type PathRefOpener = (path: string) => boolean;

let pathOpener: PathRefOpener | undefined;

/** 宿主注册一次（工作台启动时）；返回 false = 它不接这条路径，继续走兜底 */
export function setPathRefOpener(fn: PathRefOpener | undefined): void {
    pathOpener = fn;
}

/** 引用的一部分：`kind` 由 url 的 scheme 决定 */
type RefTarget = { kind: 'goal' | 'batch' | 'task' | 'gh' | 'path'; value: string };

/** 从 `task:23` / `gh:787` / `path:docs/x.md` 解出目标（不是这三种就返回 undefined） */
export function refTargetOf(url: string | undefined): RefTarget | undefined {
    if (url === undefined) return undefined;
    const colon = url.indexOf(':');
    if (colon <= 0) return undefined;
    const kind = url.slice(0, colon);
    if (kind !== 'goal' && kind !== 'batch' && kind !== 'task' && kind !== 'gh' && kind !== 'path') return undefined;
    return { kind, value: url.slice(colon + 1) };
}

function taskByNumber(chats: readonly Chat[], number: string): Chat | undefined {
    return chats.find((chat) => String(taskNumberOf(chat)) === number);
}

function chatTitleOf(chat: Chat): string {
    // 名字就在行上（2026-12-11 u248：`chat.data` 那一层没了）
    const title = chat.title;
    if (typeof title === 'string' && title.trim() !== '') return title.trim();
    return chat.id;
}

/** WorkItem卡的数据（`workItems.list` 的 rows；一个房间只拉一次，所有 chip 共用） */
interface GoalDetail {
    id: string;
    workitem: string;
    number: number;
    status: 'open' | 'done' | 'closed';
}

/** chatId → (number → WorkItem)；页面里首次用到 `#n` 时就整份拉一次，之后走缓存 */
const goalCache = new Map<string, Map<number, GoalDetail>>();
const goalLoading = new Map<string, Promise<void>>();

function goalOf(chatId: string, number: string): GoalDetail | undefined {
    return goalCache.get(chatId)?.get(Number(number));
}

/**
 * 预取整份账本（渲染就拉，不等悬停 —— 2026-12-12 用户：鼠标放上去才显示标题不对）。
 * 失败静默：chip 退回显示原文 `#n`，不假装认得出。
 */
function ensureGoals(chatId: string, onLoaded: () => void): void {
    if (goalCache.has(chatId) || goalLoading.has(chatId)) return;
    const loading = diy.workItems
        .list(chatId)
        .then((body) => {
            const map = new Map<number, GoalDetail>();
            for (const row of body.rows ?? []) {
                map.set(row.number, {
                    id: row.id,
                    workitem: row.workitem,
                    number: row.number,
                    status: row.status,
                });
            }
            goalCache.set(chatId, map);
        })
        .catch(() => undefined)
        .finally(() => {
            goalLoading.delete(chatId);
            onLoaded();
        });
    goalLoading.set(chatId, loading);
}

/** 首行截断（没有 title 字段之后，指代用的短形态一律现截） */
function shortLine(text: string, max: number): string {
    const first = (text.trim().split('\n')[0] ?? '').trim();
    return first.length > max ? `${first.slice(0, max)}…` : first;
}

/** 批状态（派生四态）→ 人话 */
const BATCH_STATUS_LABEL: Record<string, string> = {
    not_started: '未开始',
    in_progress: '进行中',
    awaiting_accept: '待验收',
    closed: '已收',
};

/** 批卡数据（`batches.list` 的 rows；一房拉一次，所有 `#B` chip 共用） */
interface BatchDetail {
    id: string;
    title: string;
    status: string;
    /** 这批里是哪几条WorkItem（id）—— WorkItem chip 反查所在批的面包屑用（2026-12-22 批 31 修改要求） */
    workItems: string[];
}

const batchCache = new Map<string, Map<string, BatchDetail>>();
const batchLoading = new Map<string, Promise<void>>();
/** 加载中 / 同批多个 `#B` chip 一齐等：完成后逐个重渲 */
const batchWaiters = new Map<string, Array<() => void>>();

function batchOf(chatId: string, batchId: string): BatchDetail | undefined {
    return batchCache.get(chatId)?.get(batchId);
}

function ensureBatches(chatId: string, onLoaded: () => void): void {
    if (batchCache.has(chatId)) return;
    const waiters = batchWaiters.get(chatId) ?? [];
    waiters.push(onLoaded);
    batchWaiters.set(chatId, waiters);
    if (batchLoading.has(chatId)) return;
    const loading = diy.batches
        .list(chatId)
        .then((body) => {
            const map = new Map<string, BatchDetail>();
            for (const batch of body.batches ?? []) {
                map.set(batch.id, {
                    id: batch.id,
                    title: batch.title,
                    status: batch.status,
                    workItems: batch.workItems ?? [],
                });
            }
            batchCache.set(chatId, map);
        })
        .catch(() => undefined)
        .finally(() => {
            batchLoading.delete(chatId);
            const done = batchWaiters.get(chatId) ?? [];
            batchWaiters.delete(chatId);
            for (const cb of done) cb();
        });
    batchLoading.set(chatId, loading);
}

/** 预取 / 监听批次表（WorkItemRefChip 也要用它反查WorkItem所在批） */
export function ensureBatchesLoaded(chatId: string, onLoaded: () => void): void {
    ensureBatches(chatId, onLoaded);
}

/** WorkItem所在批号（缓存的 batches.list 反查；批表还没加载完 / 未入批 → undefined） */
export function batchIdOfWorkItem(chatId: string, workItemId: string): string | undefined {
    const batches = batchCache.get(chatId);
    if (batches === undefined) return undefined;
    for (const batch of batches.values()) {
        if (batch.workItems.includes(workItemId)) return batch.id;
    }
    return undefined;
}

/**
 * WorkItem号 chip：`#41` → 渲染时就把标题写出来（不用悬停），悬停看状态。
 *
 * **点击不改状态**（2026-12-12 用户：不要动 focus），只把左栏账本定位到这一条并闪一下。
 */
function GoalChip({ number, label }: { number: string; label: React.ReactNode }): React.JSX.Element {
    const chat = useSelectedChat();
    const [, force] = React.useState(0);
    React.useEffect(() => {
        if (chat === undefined) return;
        ensureGoals(chat.id, () => force((value) => value + 1));
    }, [chat?.id]);
    const detail = chat === undefined ? undefined : goalOf(chat.id, number);

    const onOpen = (): void => {
        if (detail === undefined) return;
        locateWorkItem(detail.id);
    };

    const subtitle =
        detail === undefined
            ? '账本里的WorkItem编号'
            : detail.status === 'closed'
              ? '已完成'
              : '进行中';
    const shown = typeof label === 'string' ? label : `#W${number}`;
    const crumb = `#W${number}`;

    return (
        <InlineCitation>
            <InlineCitationCard>
                <InlineCitationCardTrigger
                    className="mx-0.5 font-normal"
                    onClick={onOpen}
                    title={`WorkItem ${crumb}`}
                >
                    {detail === undefined ? label : `${shown} ${shortLine(detail.workitem, 26)}`}
                </InlineCitationCardTrigger>
                <InlineCitationCardBody>
                    <InlineCitationSource
                        title={detail === undefined ? `WorkItem ${crumb}` : `${crumb} ${shortLine(detail.workitem, 60)}`}
                        description={detail === undefined ? subtitle : `${subtitle} · 点击在左栏定位这条`}
                    />
                </InlineCitationCardBody>
            </InlineCitationCard>
        </InlineCitation>
    );
}

/** 批号 chip：`#B2` → 渲染时把批标题写出来，悬停看状态；点击在左栏定位到那张批卡片 */
function BatchChip({ number, label }: { number: string; label: React.ReactNode }): React.JSX.Element {
    const chat = useSelectedChat();
    const [, force] = React.useState(0);
    React.useEffect(() => {
        if (chat === undefined) return;
        ensureBatches(chat.id, () => force((value) => value + 1));
    }, [chat?.id]);
    const detail = chat === undefined ? undefined : batchOf(chat.id, number);
    const statusLabel = detail === undefined ? undefined : (BATCH_STATUS_LABEL[detail.status] ?? detail.status);
    const onOpen = (): void => {
        locateBatch(number);
    };
    const crumb = `#B${number}`;
    return (
        <InlineCitation>
            <InlineCitationCard>
                <InlineCitationCardTrigger
                    className="mx-0.5 font-normal"
                    onClick={onOpen}
                    title={detail === undefined ? crumb : `${crumb} ${detail.title}`}
                >
                    {detail === undefined ? label : `${String(label)} ${shortLine(detail.title, 26)}`}
                </InlineCitationCardTrigger>
                <InlineCitationCardBody>
                    <InlineCitationSource
                        title={detail === undefined ? crumb : `${crumb} ${shortLine(detail.title, 60)}`}
                        description={
                            detail === undefined
                                ? '账本里的批号'
                                : `${statusLabel ?? ''} · 点击在左栏定位这批`
                        }
                    />
                </InlineCitationCardBody>
            </InlineCitationCard>
        </InlineCitation>
    );
}

/**
 * 一条引用 chip。`label` 是正文里原本写的整段（`PR #787` / `#23` / 路径）—— 拿得到
 * 实体时改用更短的可读名，拿不到就原样显示（**不假装认得出**）。
 */
export function CiteChip({ target, label }: { target: RefTarget; label: React.ReactNode }): React.JSX.Element {
    const chats = useChats();
    const works = useWorks();
    // 房间 → 项目仓库（行上的 `repo`，由服务端从 `.git/config` 补，见 apps/diy/server/git-repo.ts）
    const chat = useSelectedChat();
    const repo = typeof chat?.repo === 'string' ? chat.repo : undefined;
    const [copied, setCopied] = React.useState(false);
    const [hover, setHover] = React.useState(false);

    // ── goal：WorkItem号（`#W3` / 旧 `u3`）→ 按需拉真实数据 ──
    if (target.kind === 'goal') return <GoalChip number={target.value} label={label} />;
    if (target.kind === 'batch') return <BatchChip number={target.value} label={label} />;

    // ── task：按号找房间（2026-12-12 起正文写作 `##76`）──────────────────
    if (target.kind === 'task') {
        const chat = taskByNumber(works, target.value) ?? taskByNumber(chats, target.value);
        const title = chat === undefined ? undefined : chatTitleOf(chat);
        const onOpen = (): void => {
            // 批 11 / u43：有 Work 引用的消息点击 → 打开 Work 页（不再只是侧栏定位）
            if (chat !== undefined) actions.select(chat.id);
        };
        /*
         * 找不到时**卡片自己说清楚**（2026-12-12 用户：「##44 不行，是被删了？」）：
         * chip 变灰 + 悬停写「不在当前列表（可能已删除 / 还没加载）」，点击不再假装能定位 ——
         * 以前它照样发定位事件，侧栏没那行就什么也不发生，看起来像坏了。
         */
        return (
            <InlineCitation>
                <InlineCitationCard>
                    <InlineCitationCardTrigger
                        className={`mx-0.5 font-normal ${chat === undefined ? 'text-muted-foreground line-through decoration-muted-foreground/50' : ''}`}
                        onClick={chat === undefined ? undefined : onOpen}
                        title={
                            chat === undefined
                                ? `任务 ##${target.value} 不在当前列表（可能已删除 / 还没加载）`
                                : `任务 ##${target.value} · 点击打开 Work 页`
                        }
                    >
                        {chat === undefined ? label : `t${target.value} ${title ?? ''}`}
                    </InlineCitationCardTrigger>
                    <InlineCitationCardBody>
                        {chat === undefined ? (
                            <InlineCitationSource
                                title={`任务 t${target.value} · 不在当前列表`}
                                description="可能已删除，或者这个实例还没加载到它（换实例 / 换数据根就会这样）。"
                            />
                        ) : (
                            <InlineCitationSource
                                title={`t${target.value} ${title ?? ''}`}
                                description="在侧栏「历史任务」里 · 点击定位到那一行（不切页面）"
                            />
                        )}
                    </InlineCitationCardBody>
                </InlineCitationCard>
            </InlineCitation>
        );
    }

    // ── gh：**当前房间所属项目**的 PR（不同项目在不同仓库，用户 2026-12-10 报过）──
    if (target.kind === 'gh') {
        const url = repo === undefined ? undefined : `https://github.com/${repo}/pull/${target.value}`;
        return (
            <InlineCitation>
                <InlineCitationCard>
                    <InlineCitationCardTrigger
                        className="mx-0.5 font-normal"
                        aria-label={`PR #${target.value}`}
                        onClick={url === undefined ? undefined : () => window.open(url, '_blank', 'noreferrer')}
                    >
                        {label}
                    </InlineCitationCardTrigger>
                    <InlineCitationCardBody>
                        {url === undefined ? (
                            <InlineCitationSource
                                title={`PR #${target.value}`}
                                description="这个房间没有 GitHub 仓库（或仓库不是 GitHub 上的）—— 没法生成链接。"
                            />
                        ) : (
                            <InlineCitationSource
                                title={`${repo} · PR #${target.value}`}
                                description="点击在浏览器里打开这个 PR"
                                url={url}
                            />
                        )}
                    </InlineCitationCardBody>
                </InlineCitationCard>
            </InlineCitation>
        );
    }

    // ── path：仓库里的一个文件 ────────────────────────────────────────
    // 浏览器里用 `/repo/<相对路径>`（服务端 apps/diy/server/repo-files.ts 把 md/html 发成页面），
    // 打不开的（`file://`）才退成复制。宿主注册了 opener 就先交给它（桌面端能开编辑器）。
    const href = artifactHref(target.value);
    const opens = href !== null;
    const onActivate = (): void => {
        if (pathOpener !== undefined && pathOpener(target.value)) return;
        if (href !== null) {
            window.open(new URL(href, window.location.origin).toString(), '_blank', 'noreferrer');
            return;
        }
        void navigator.clipboard?.writeText(target.value).then(() => {
            setCopied(true);
            window.setTimeout(() => setCopied(false), 1500);
        });
    };
    return (
        <InlineCitation>
            <InlineCitationCard>
                <InlineCitationCardTrigger
                    className="mx-0.5 font-mono font-normal"
                    onMouseEnter={() => setHover(true)}
                    onMouseLeave={() => {
                        setHover(false);
                        setCopied(false);
                    }}
                    onClick={onActivate}
                    title={target.value}
                >
                    {label}
                </InlineCitationCardTrigger>
                <InlineCitationCardBody>
                    <InlineCitationSource title={target.value}>
                        <span className="flex items-center gap-1 text-xs">
                            {opens ? <ExternalLink className="size-3" /> : <Copy className="size-3" />}
                            {copied ? '已复制路径' : opens ? '点击打开这个文件' : hover ? '点击复制路径' : ''}
                        </span>
                    </InlineCitationSource>
                </InlineCitationCardBody>
            </InlineCitationCard>
        </InlineCitation>
    );
}
