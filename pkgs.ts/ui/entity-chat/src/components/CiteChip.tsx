// CiteChip —— 正文引用记号渲染成的 inline citation（2026-12-10）
//
// 与 markdown/citationRefs.ts 配对：那边把 text 里 `#23` / `PR #787` / `docs/x.md`
// 拆成 `task:` / `gh:` / `path:` 的 link 节点，这里接住并画成 chip。
//
// 外观用 shadcn AI Elements 的 Inline Citation（`@diy-agent/ui-shadcn` 的
// `InlineCitation*` 一族）：Button(xs) 触发 Hover Card，不是 Badge —— 能拿键盘焦点。
//
// 三种引用的数据来源与动作：
//   · task:<n>  —— 任务号（`Room.data.number`，见 model.ts 的 taskNumberOf）。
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
import { taskNumberOf, type Room } from '../model';
import { actions, useRooms, useSelectedRoom } from '../store';

/** 路径引用的宿主动作：桌面端可以开编辑器；没注册时退成复制（见头注） */
export type PathRefOpener = (path: string) => boolean;

let pathOpener: PathRefOpener | undefined;

/** 宿主注册一次（工作台启动时）；返回 false = 它不接这条路径，继续走兜底 */
export function setPathRefOpener(fn: PathRefOpener | undefined): void {
    pathOpener = fn;
}

/** 引用的一部分：`kind` 由 url 的 scheme 决定 */
type RefTarget = { kind: 'goal' | 'task' | 'gh' | 'path'; value: string };

/** 从 `task:23` / `gh:787` / `path:docs/x.md` 解出目标（不是这三种就返回 undefined） */
export function refTargetOf(url: string | undefined): RefTarget | undefined {
    if (url === undefined) return undefined;
    const colon = url.indexOf(':');
    if (colon <= 0) return undefined;
    const kind = url.slice(0, colon);
    if (kind !== 'goal' && kind !== 'task' && kind !== 'gh' && kind !== 'path') return undefined;
    return { kind, value: url.slice(colon + 1) };
}

function taskByNumber(rooms: readonly Room[], number: string): Room | undefined {
    return rooms.find((room) => String(taskNumberOf(room)) === number);
}

function roomTitleOf(room: Room): string {
    // 名字就在行上（2026-12-11 u248：`room.data` 那一层没了）
    const title = room.title;
    if (typeof title === 'string' && title.trim() !== '') return title.trim();
    return room.id;
}

/**
 * 一条引用 chip。`label` 是正文里原本写的整段（`PR #787` / `#23` / 路径）—— 拿得到
 * 实体时改用更短的可读名，拿不到就原样显示（**不假装认得出**）。
 */
export function CiteChip({ target, label }: { target: RefTarget; label: React.ReactNode }): React.JSX.Element {
    const rooms = useRooms();
    // 房间 → 项目仓库（行上的 `repo`，由服务端从 `.git/config` 补，见 apps/diy2/server/git-repo.ts）
    const room = useSelectedRoom();
    const repo = typeof room?.repo === 'string' ? room.repo : undefined;
    const [copied, setCopied] = React.useState(false);
    const [hover, setHover] = React.useState(false);

    // ── goal：需求号（workitem number，账本里的 #41）──────────────────
    // 账本数据不在对话 store 里（要单独拉 units.list），这里只回答「这是什么」；
    // 点开去房间的账本面板（后续可接 units.list 做标题/状态）。
    if (target.kind === 'goal') {
        return (
            <InlineCitation>
                <InlineCitationCard>
                    <InlineCitationCardTrigger className="mx-0.5 font-normal" title={`需求 #${target.value}`}>
                        {label}
                    </InlineCitationCardTrigger>
                    <InlineCitationCardBody>
                        <InlineCitationSource
                            title={`需求 #${target.value}`}
                            description="任务账本里的需求编号（workitem number）——打开房间的账本面板看它。"
                        />
                    </InlineCitationCardBody>
                </InlineCitationCard>
            </InlineCitation>
        );
    }

    // ── task：按号找房间（2026-12-12 起正文写作 `##76`）──────────────────
    if (target.kind === 'task') {
        const room = taskByNumber(rooms, target.value);
        const title = room === undefined ? undefined : roomTitleOf(room);
        const onOpen = (): void => {
            if (room === undefined) return;
            actions.navigate({ page: 'room', id: room.id });
        };
        return (
            <InlineCitation>
                <InlineCitationCard>
                    <InlineCitationCardTrigger
                        className="mx-0.5 font-normal"
                        onClick={room === undefined ? undefined : onOpen}
                        title={room === undefined ? `没有这个任务：${target.value}` : `任务 ##${target.value}`}
                    >
                        {room === undefined ? label : `##${target.value} ${title ?? ''}`}
                    </InlineCitationCardTrigger>
                    <InlineCitationCardBody>
                        {room === undefined ? (
                            <InlineCitationSource
                                title={`任务 ##${target.value} 不在当前列表`}
                                description="可能还没加载完，或者它已被删掉。"
                            />
                        ) : (
                            <InlineCitationSource
                                title={`##${target.value} ${title ?? ''}`}
                                description="点击打开这个任务"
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
    // 浏览器里用 `/repo/<相对路径>`（服务端 apps/diy2/server/repo-files.ts 把 md/html 发成页面），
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
