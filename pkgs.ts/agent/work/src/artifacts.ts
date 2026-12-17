// artifacts.ts —— 产物（文档 / 服务 / 证据 / 图）的识别与存取（2026-11-28）
//
// ── 要解决的问题 ───────────────────────────────────────────────
// 用户实测：当前库 1414 条人类发言里 **150 条（10.6%）在提链接 / lab / 端口** ——
// 「给我链接」「弄完先看 lab 给链接」「lab 挂了重启一下」。根因不是人爱问，而是**产物没有归属**：
// 一份阶段文档只在 worktree 里（分支一删就打不开）、一个 lab 只在一句话里（停了没人知道）、
// 一个 commit 只在汇报里（谁记得住）。而要它的时候，只能在聊天里翻滚。
//
// ── 判据：什么算「产物」 ───────────────────────────────────────
// 一条**能被点开/打开的、做完之后还在的东西**：
//   · service —— `http://127.0.0.1:58062/...`（带端口的本地服务 = lab / staging）
//   · doc     —— `docs/testing.md` / `file:///.../x.md`（阶段性文档、设计稿）
//   · evidence—— PR / commit / issue（"它落成什么了"）
//   · image / report —— 截图、报告文件
// 不算产物：`https://example.com` 这类随口引用的资料（kind=link 也存，但界面默认不铺）
//
// ── 挂在哪 ─────────────────────────────────────────────────────
// **房间是容器，条目是归属**：一行产物同时记 `chat_id`（住在哪个房）与 `requirement_id`
// （哪条需求/目标的）。`requirement_id` 由宿主盖：这一轮在做哪条需求，就挂到它名下；
// 没有在做的那就是房间级（界面上归「这个房的产物」）。
//
// 为什么不做成「消息的一部分」：消息是**流水**（压缩会吞掉、翻页会翻走），
// 产物是**清单**（要按名字找、要看它还活着没）。两类东西的寿命不同，存一张表才谈得上
// 「这个 lab 现在还在跑吗」「这份文档过期没有」。

/** 产物种类（与界面上的分组一一对应；顺序即界面顺序） */
export const ARTIFACT_KINDS = ['service', 'doc', 'evidence', 'image', 'report', 'link'] as const;
export type ArtifactKind = (typeof ARTIFACT_KINDS)[number];

/** 还活着吗（`gone` = 服务停了 / 文件被删了；由 `check` 或人手动标） */
export type ArtifactStatus = 'live' | 'gone';

export interface Artifact {
    id: string;
    entityId: string;
    /** 挂在哪条需求/目标下；空串 = 房间级 */
    requirementId: string;
    kind: ArtifactKind;
    url: string;
    /** 从地址里截出来的文件名（`2026-11-30-x.html`）—— 给人当兜底显示 */
    label: string;
    /** 一句话短描述（「四状态 UI：执行中 / 暂停 / 会议 / 完成」）；空串 = 没写，界面回退 label */
    title: string;
    status: ArtifactStatus;
    /** 从哪条消息认出来的（chat_entries.item_id）；人手动加的为空 */
    sourceMessageId: string;
    /** 来源消息的可靠行身份（`chat_entries.seq`；老数据/人手动可能没有） */
    sourceEntrySeq?: number;
    createdAt: number;
    checkedAt: number | null;
    /**
     * 归属的显示名与状态（读的时候 join `work_requirements` 填）。
     *
     * 为什么在**读**的时候补而不是存一份：需求标题会改、状态会变；存副本就是给自己造一份会过期的影子。
     * `requirementId === ''`（任务级）时这两个字段为空。
     */
    requirementTitle: string;
    requirementStatus: string;
}

const URL_RE = /\bhttps?:\/\/[^\s<>"'`)\]}，。；、）】]+/g;
/** 带端口的本地地址 = 服务（`127.0.0.1:58062` 或 `localhost:5192`） */
const SERVICE_RE = /^https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::(\d+))?/i;
/** 仓库相对路径的文档（`docs/testing.md`）—— 分支一删就失效的那种 */
// 前面只要求「不是路径字符」：中文标点（`文档：docs/testing.md`）也得认，
// 固定前缀白名单永远会漏（第一次写就漏了「：」）
const REL_DOC_RE = /(?<![\w./-])((?:docs|design|research)[\w./-]*\.(?:md|html|css|json))(?!\w)/g;
/** `file://` 绝对路径：能打开，但**只在当前这台机器当前这个 worktree 有效** */
const FILE_RE = /\bfile:\/\/[^\s<>"'`)\]}，。；、）】]+/g;
const PR_RE = /\bhttps?:\/\/github\.com\/[\w.-]+\/[\w.-]+\/(?:pull|issues|commit)\/[\w-]+/g;

/** 从一条文本里认出产物（去重、保序）。纯函数，便于单测。 */
export function detectArtifacts(text: string): Array<{ kind: ArtifactKind; url: string }> {
    const seen = new Set<string>();
    const out: Array<{ kind: ArtifactKind; url: string }> = [];
    const push = (kind: ArtifactKind, raw: string): void => {
        const url = raw.replace(/[).,;:]+$/, '');
        if (url === '' || seen.has(url)) return;
        seen.add(url);
        out.push({ kind, url });
    };

    for (const match of text.matchAll(PR_RE)) push('evidence', match[0]);
    for (const match of text.matchAll(FILE_RE)) push('doc', match[0]);
    for (const match of text.matchAll(REL_DOC_RE)) push('doc', match[1]);
    for (const match of text.matchAll(URL_RE)) {
        const url = match[0];
        if (PR_RE.test(url)) continue;
        // 先按扩展名分类再看「是不是本地服务」：`http://127.0.0.1:5192/a.png` 是**一张图**，
        // 不是「一个服务」—— 服务的判据（host + 端口）对任何本地地址都成立，先判就把图吞了
        if (/\.(?:png|jpe?g|gif|webp)(?:\?|$)/i.test(url)) {
            push('image', url);
            continue;
        }
        if (/\.pdf(?:\?|$)/i.test(url)) {
            push('report', url);
            continue;
        }
        push(SERVICE_RE.test(url) ? 'service' : 'link', url);
    }
    return out;
}

/** 产物的显示名：服务给「地址最后一段」，文档给文件名，其余给原地址 */
export function artifactLabel(kind: ArtifactKind, url: string): string {
    try {
        if (kind === 'doc') {
            const clean = url.startsWith('file://') ? decodeURIComponent(url.replace(/^file:\/\//, '')) : url;
            return clean.split('/').filter(Boolean).slice(-1)[0] ?? clean;
        }
        if (kind === 'service' || kind === 'link' || kind === 'evidence' || kind === 'image') {
            const parsed = new URL(url);
            if (kind === 'service') return `${parsed.host}${parsed.pathname === '/' ? '' : parsed.pathname}`;
            return `${parsed.host}${parsed.pathname}`.slice(0, 80);
        }
        return url;
    } catch {
        return url;
    }
}

/** 只用到 sqlite 的这几口（便于单测直接喂内存库，不依赖 openStore 的整套装配） */
export interface DbLike {
    prepare(sql: string): {
        run(...args: unknown[]): unknown;
        all(...args: unknown[]): unknown[];
        get(...args: unknown[]): unknown;
    };
}

/**
 * 把一条文本里认出的产物写进表（幂等：同 `(chat_id, url)` 只留一行，首次见到的时间不改）。
 *
 * 返回**新写入**的条数。`requirementId` 由调用方给：宿主按「这一轮在做哪条需求」盖章；
 * 没有在做的那条就留空 = 房间级（这比硬塞一条错误的归属好：错的归属比没有更坏）。
 */
export function recordArtifacts(
    db: DbLike,
    input: {
        entityId: string;
        requirementId?: string;
        messageId?: string;
        /** 来源消息行号（`chat_entries.seq`）；不给时按 entityId+messageId 查 */
        sourceSeq?: number;
        text: string;
        at?: number;
        newId: (now: number) => string;
    },
): number {
    const found = detectArtifacts(input.text);
    if (found.length === 0) return 0;
    const at = input.at ?? Date.now();
    const sourceSeq =
        input.sourceSeq ??
        (() => {
            if (input.messageId === undefined || input.messageId === '') return undefined;
            try {
                const row = db
                    .prepare(
                        'SELECT seq FROM chat_entries WHERE chat_id = ? AND item_id = ? ORDER BY seq DESC LIMIT 1',
                    )
                    .get(input.entityId, input.messageId) as { seq?: number } | undefined;
                return row?.seq === undefined ? undefined : Number(row.seq);
            } catch {
                return undefined;
            }
        })();
    const stmt = db.prepare(
        'INSERT INTO work_artifacts (id, chat_id, requirement_id, kind, url, label, title, status, source_message_id, source_entry_seq, created_at) ' +
            'VALUES (?,?,?,?,?,?,?,?,?,?,?) ' +
            'ON CONFLICT(chat_id, url) DO UPDATE SET ' +
            // 归属只补不改：先挂到房间级、后来才做那条需求时补上；已经有归属就不动（谁先认领算谁的）
            "requirement_id = CASE WHEN work_artifacts.requirement_id = '' THEN excluded.requirement_id ELSE work_artifacts.requirement_id END, " +
            'source_entry_seq = COALESCE(work_artifacts.source_entry_seq, excluded.source_entry_seq)',
    );
    let inserted = 0;
    for (const [index, found1] of found.entries()) {
        const before = (
            db
                .prepare('SELECT COUNT(*) AS n FROM work_artifacts WHERE chat_id = ? AND url = ?')
                .get(input.entityId, found1.url) as { n: number }
        ).n;
        stmt.run(
            // 同一毫秒里多条产物：用 index 挤开顺序位，保证 id 单调
            input.newId(at + index),
            input.entityId,
            input.requirementId ?? '',
            found1.kind,
            found1.url,
            artifactLabel(found1.kind, found1.url),
            // 自动捕获时没人给它写短描述：留空，界面回退到 label（人有空再用 work_artifact 补）
            '',
            'live',
            input.messageId ?? '',
            sourceSeq ?? null,
            at,
        );
        if (before === 0) inserted += 1;
    }
    return inserted;
}

function toArtifact(row: Record<string, unknown>): Artifact {
    return {
        id: String(row['id']),
        entityId: String(row['chat_id']),
        requirementId: String(row['requirement_id'] ?? ''),
        kind: String(row['kind']) as ArtifactKind,
        url: String(row['url']),
        label: String(row['label'] ?? ''),
        title: String(row['title'] ?? ''),
        status: String(row['status'] ?? 'live') as ArtifactStatus,
        sourceMessageId: String(row['source_message_id'] ?? ''),
        ...(row['source_entry_seq'] === null || row['source_entry_seq'] === undefined
            ? {}
            : { sourceEntrySeq: Number(row['source_entry_seq']) }),
        createdAt: Number(row['created_at']),
        checkedAt: row['checked_at'] === null || row['checked_at'] === undefined ? null : Number(row['checked_at']),
        // 归属的「名字」= 需求首行短形态（2026-12-09 起没有 title 字段）
        requirementTitle: shortRequirement(String(row['requirement_title'] ?? '')),
        requirementStatus: String(row['requirement_status'] ?? ''),
    };
}

/** 归属的短名字：需求首行、截到 40 字（2026-12-09 起没有 title 字段，现截） */
function shortRequirement(text: string, max = 40): string {
    const firstLine = (text.trim().split('\n')[0] ?? '').trim();
    return firstLine.length > max ? `${firstLine.slice(0, max)}…` : firstLine;
}

/**
 * 一个房里的产物（新→旧）。
 *
 * `requirementId` 给了就**只**返回挂在那条需求/目标名下的；不给 = 整个任务级（含 `requirement_id = ''` 的）。
 *
 * 2026-11-29 改：以前「给 requirementId 时把房间级的一并带上」，理由是「整个任务共用的东西，
 * 看哪条需求时都该在」。实际效果是**每条目标/需求的详情里都重复列同一批产物** ——
 * 用户报「每个 goal 里都有一样的产物」。共用 ≠ 复制：任务级的应该在**一处**（任务概览）出现，
 * 需求详情里只放它自己的，另加一行「另有 N 条任务级」指过去。
 */
export function listArtifacts(db: DbLike, query: { entityId: string; requirementId?: string }): Artifact[] {
    // join 一次 `work_requirements` 拿归属的标题与状态：界面要显示「这条产物属于哪个目标/需求」，
    // 再让 UI 去查一遍等于每个房间里 N+1 次 RPC。
    const base =
        'SELECT a.*, u.requirement AS requirement_title, u.status AS requirement_status FROM work_artifacts a ' +
        'LEFT JOIN work_requirements u ON u.task_id = a.chat_id AND u.id = a.requirement_id ';
    const rows =
        query.requirementId === undefined || query.requirementId === ''
            ? (db.prepare(`${base}WHERE a.chat_id = ? ORDER BY a.id DESC`).all(query.entityId) as Record<
                  string,
                  unknown
              >[])
            : (db
                  .prepare(`${base}WHERE a.chat_id = ? AND a.requirement_id = ? ORDER BY a.id DESC`)
                  .all(query.entityId, query.requirementId) as Record<string, unknown>[]);
    return rows.map(toArtifact);
}

/** 标死/救活（lab 停了、文档被删了）。`checkedAt` 记这次判断的时刻 */
export function setArtifactStatus(
    db: DbLike,
    input: { entityId: string; url: string; status: ArtifactStatus; at?: number },
): void {
    db.prepare('UPDATE work_artifacts SET status = ?, checked_at = ? WHERE chat_id = ? AND url = ?').run(
        input.status,
        input.at ?? Date.now(),
        input.entityId,
        input.url,
    );
}

/**
 * 显式挂一条产物（模型 / 人指定，不走「扫消息」那条路）。
 *
 * 为什么要有它：自动捕获只认「落消息那一刻有 doing 的需求」，实测 106 条里 83 条落在任务级 ——
 * 归属对不上具体需求。用户说「这条是 X 的产物」「把那个 lab 地址更新一下」时，
 * 模型得有个**结构化出口**去改，而不是在正文里承诺（正文会被压缩改写，账本里什么也没变）。
 *
 * 语义：同 `(entityId, url)` 就更新那几列（kind / label / requirementId），没有就插入。
 */
export function attachArtifact(
    db: DbLike,
    input: {
        entityId: string;
        url: string;
        kind?: ArtifactKind;
        label?: string;
        title?: string;
        requirementId?: string;
        at?: number;
        newId: (now: number) => string;
    },
): Artifact {
    const at = input.at ?? Date.now();
    const kind = input.kind ?? kindOfUrl(input.url);
    const label = input.label ?? artifactLabel(kind, input.url);
    db.prepare(
        'INSERT INTO work_artifacts (id, chat_id, requirement_id, kind, url, label, title, status, source_message_id, created_at) ' +
            'VALUES (?,?,?,?,?,?,?,?,?,?) ' +
            'ON CONFLICT(chat_id, url) DO UPDATE SET ' +
            'kind = excluded.kind, label = excluded.label, ' +
            "requirement_id = CASE WHEN excluded.requirement_id = '' THEN work_artifacts.requirement_id ELSE excluded.requirement_id END, " +
            "status = 'live'",
    ).run(
        input.newId(at),
        input.entityId,
        input.requirementId ?? '',
        kind,
        input.url,
        label,
        input.title ?? '',
        'live',
        '',
        at,
    );
    return toArtifact(
        db.prepare('SELECT * FROM work_artifacts WHERE chat_id = ? AND url = ?').get(input.entityId, input.url) as Record<
            string,
            unknown
        >,
    );
}

/** 改一条产物：换地址（旧地址作废）/ 改显示名 / 改归属 / 标死或救活 */
export function updateArtifact(
    db: DbLike,
    input: {
        entityId: string;
        url: string;
        newUrl?: string;
        label?: string;
        title?: string;
        requirementId?: string;
        status?: ArtifactStatus;
        at?: number;
    },
): number {
    const at = input.at ?? Date.now();
    const exists = db
        .prepare('SELECT id FROM work_artifacts WHERE chat_id = ? AND url = ?')
        .get(input.entityId, input.url);
    if (exists === undefined) return 0;
    if (input.newUrl !== undefined && input.newUrl !== '' && input.newUrl !== input.url) {
        const kind = kindOfUrl(input.newUrl);
        db.prepare(
            'UPDATE work_artifacts SET url = ?, kind = ?, label = ?, checked_at = ? WHERE chat_id = ? AND url = ?',
        ).run(input.newUrl, kind, input.label ?? artifactLabel(kind, input.newUrl), at, input.entityId, input.url);
    }
    if (input.title !== undefined) {
        db.prepare('UPDATE work_artifacts SET title = ? WHERE chat_id = ? AND url = ?').run(
            input.title,
            input.entityId,
            input.newUrl ?? input.url,
        );
    }
    if (input.label !== undefined && input.newUrl === undefined) {
        db.prepare('UPDATE work_artifacts SET label = ? WHERE chat_id = ? AND url = ?').run(
            input.label,
            input.entityId,
            input.url,
        );
    }
    if (input.requirementId !== undefined) {
        db.prepare('UPDATE work_artifacts SET requirement_id = ? WHERE chat_id = ? AND url = ?').run(
            input.requirementId,
            input.entityId,
            input.newUrl ?? input.url,
        );
    }
    if (input.status !== undefined) {
        db.prepare('UPDATE work_artifacts SET status = ?, checked_at = ? WHERE chat_id = ? AND url = ?').run(
            input.status,
            at,
            input.entityId,
            input.newUrl ?? input.url,
        );
    }
    return 1;
}

/** 删一条产物（认错了的；lab 停了请用 `updateArtifact(status:'gone')` 而不是删） */
export function dropArtifact(db: DbLike, input: { entityId: string; url: string }): number {
    const result = db
        .prepare('DELETE FROM work_artifacts WHERE chat_id = ? AND url = ?')
        .run(input.entityId, input.url) as {
        changes?: number;
    };
    return result.changes ?? 0;
}

/** 只给一个地址时猜种类（显式 attach 不传 kind 就用它） */
export function kindOfUrl(url: string): ArtifactKind {
    const found = detectArtifacts(url);
    return found[0]?.kind ?? 'link';
}
