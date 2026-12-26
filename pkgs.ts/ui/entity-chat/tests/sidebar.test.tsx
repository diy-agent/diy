// sidebar.test.tsx —— 侧栏四块真的被铺出来了吗？（SSR 到字符串，不需要 DOM）
//
// 为什么值得一个「渲染冒烟」：类型检查和纯函数测试盖不到「来源到底有没有被铺出来」——
// 表现只是侧栏安静地空着。这里用 renderToStaticMarkup 断言：
//   1. 有数据时内建四块都在（置顶 / 项目 / 历史 / 未归属）；
//   2. 底部设置入口是可选的（宿主自己已有入口时不传，如工作台的标题栏）。

import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { railInitialOf } from '../src/components/ChatName';
import { Sidebar, nextNavMode, type NavMode } from '../src/components/Sidebar';
import type { Chat } from '../src/model';
import { actions, setDiy2Client } from '../src/store';

const chats: Chat[] = [
    ({
	id: 'proj:diy',
	type: 'project',
	modelKey: 'm',
	name: 'diy',
	dir: '~/git/diy/diy',
	botIds: []
}),
    ({
	id: 'task:t-open',
	type: 'task',
	modelKey: 'm',
	title: '在跑的任务',
	projectId: 'proj:diy',
	status: 'open',
	botIds: []
}),
    ({
	id: 'task:t-closed',
	type: 'task',
	modelKey: 'm',
	title: '收工的任务',
	projectId: 'proj:diy',
	status: 'closed',
	closedAt: Date.now() - 3 * 36e5,
	number: 42,
	botIds: []
}),
    ({
	id: 'task:t-closed-legacy',
	type: 'task',
	modelKey: 'm',
	title: '老数据任务',
	projectId: 'proj:diy',
	status: 'closed',
	closedAt: Date.now() - 5 * 36e5,
	botIds: []
}),
    ({
	id: 'stock-1',
	type: 'stock',
	modelKey: 'm',
	name: '孤儿容器',
	botIds: []
}),
];

const HOST = {
    open: true,
    onToggle: () => undefined,
    onCreateProject: () => undefined,
    onCreateTask: () => undefined,
    onRequestDelete: () => undefined,
    onOpenSettings: () => undefined,
};

function render(): string {
    return renderToStaticMarkup(<Sidebar {...HOST} />);
}

/** 从 SSR 出来的 HTML 里取一行：按行容器切段，找包含这个链接的那一段 */
function rowOf(html: string, href: string): string {
    return html.split('class="group relative flex w-full').find((row) => row.includes(`href="${href}"`)) ?? '';
}

/**
 * 历史任务行的切分点（与项目树不同：没有 `relative`）。
 *
 * 单独立一个：历史行要断言「编号 / 项目 tag / 关闭时刻」这些只属于这一区的字段，
 * 用 `rowOf` 会切到项目树的行上去。
 */
function historyRowOf(html: string, href: string): string {
    return html.split('class="group flex w-full').find((row) => row.includes(`href="${href}"`)) ?? '';
}

beforeEach(async () => {
    // 命令面走 RPC：注入假客户端，喂一份固定的房间列表（目录为空 = 用服务端缺省模型）
    setDiy2Client({
        chat: { list: async () => chats, bots: async () => [] },
        // 模型目录回包里的 `configured` / `snapshotMissing` 是真状态字段（横幅据此画），不是兼容字段
        models: {
            list: async () => ({ providers: [], configured: true, modelConfigPath: '', snapshotMissing: false }),
        },
        load: async () => ({ items: [], deliveries: [], asks: [], answeredAsks: [] }),
        watch: () => () => undefined,
        drafts: { list: async () => ({ drafts: [] }), put: async () => ({ updatedAt: 0 }), remove: async () => ({}) },
    } as never);
    actions.bootstrap();
    // bootstrap 是 fire-and-forget，等它把 emit 做完（两轮微任务足够）
    await new Promise((resolve) => setTimeout(resolve, 100));
});

afterEach(() => {
    vi.unstubAllGlobals();
});

describe('侧栏按注册表渲染', () => {
    it('内建三块都在：项目树 / 历史任务 / 未归属', () => {
        const html = render();
        expect(html).toContain('项目');
        expect(html).toContain('diy');
        // 侧栏统一 @ 符号：项目行显示 @diy
        expect(rowOf(html, '/chat/proj/diy')).toContain('>@<');
        expect(html).toContain('data-sidebar-history');
        expect(html).toContain('收工的任务');
        expect(html).toContain('未归属');
        expect(html).toContain('孤儿容器');
    });

    it('历史任务行显示任务编号（@n），老数据没编号就不画', () => {
        // 用户 2026-12-09：历史任务列表要能看见任务序号。
        // 项目树的任务行早就有（ChatRow），历史区漏了 —— 翻旧账时标题重名 / 被改过，
        // 编号是唯一能认人的东西。
        const html = render();
        const closed = historyRowOf(html, '/chat/task/t-closed');
        expect(closed).toMatch(/>@42</);
        // 位置与项目树一致：在状态图标之后、标题之前
        expect(closed.indexOf('@42')).toBeLessThan(closed.indexOf('收工的任务'));
        // 老数据没 number：不显示占位（0 / id 都不是编号）。
        // 断言用 `>@n<` 这个形态，不用裸 `@` —— 切出来的这一行还会带上 buttons 的 class
        // （里面就有 `&#x27;`），裸 `@` 会假阳性。
        const legacy = historyRowOf(html, '/chat/task/t-closed-legacy');
        expect(legacy).toContain('老数据任务');
        expect(legacy).not.toMatch(/>@\d+</);
    });

    it('运行态画在状态图标上：项目行不聚合子任务，行底色只表选中', async () => {
        setDiy2Client({
            chat: { list: async () => chats.map((chat) => ({ ...chat, running: chat.id === 'task:t-open' ? 1 : 0 })), bots: async () => [] },
            models: { list: async () => ({ providers: [] }) },
            load: async () => ({ items: [], deliveries: [], asks: [], answeredAsks: [] }),
            watch: () => () => undefined,
            drafts: {
                list: async () => ({ drafts: [] }),
                put: async () => ({ updatedAt: 0 }),
                remove: async () => ({}),
            },
        } as never);
        actions.bootstrap();
        await new Promise((resolve) => setTimeout(resolve, 100));

        const html = render();
        // 在跑的那一行：状态图标变绿并带「在跑」动效（2026-12-22 与标题栏同套）
        expect(rowOf(html, '/chat/task/t-open')).toContain('text-emerald-500');
        expect(rowOf(html, '/chat/task/t-open')).toContain('animate-pulse');
        // 项目行**不聚合子任务**的运行态（子行自己会亮；聚合会让同一个状态在树上出现两次，
        // 也被读成「项目在跑」——2026-11-25 用户报的「空会话也有轮次中呼吸」）
        expect(rowOf(html, '/chat/proj/diy')).not.toContain('animate-pulse');
        // 底色只表「当前在看哪一行」：没选中这一行时，在跑的它也不带 bg-accent
        expect(rowOf(html, '/chat/task/t-open')).not.toContain('bg-accent');
    });

    it('项目行也有任务行那套状态：自己出错变红 / 自己在跑呼吸 / 自己排队转', async () => {
        // 用户 2026-11-26：「项目也是 bot，也需要有和任务一样的状态图标信息」。
        // 项目房间自己就有成员和轮次（实数据里 `proj:diy` 跑了 131 轮），所以「上一轮出错」
        // 「正在运行」「排队」对项目同样成立 —— 注意这三项都是**它自己的**，不是子任务的。
        setDiy2Client({
            chat: {
                list: async () =>
                    chats.map((chat) =>
                        chat.id === 'proj:diy' ? { ...chat, broken: 1, running: 1, queued: 2 } : chat,
                    ),
            },
            models: { list: async () => ({ providers: [] }) },
            load: async () => ({ items: [], deliveries: [], asks: [], answeredAsks: [] }),
            watch: () => () => undefined,
            drafts: {
                list: async () => ({ drafts: [] }),
                put: async () => ({ updatedAt: 0 }),
                remove: async () => ({}),
            },
        } as never);
        actions.bootstrap();
        await new Promise((resolve) => setTimeout(resolve, 0));

        const projectRow = rowOf(render(), '/chat/proj/diy');
        expect(projectRow).toContain('text-destructive'); // 上一轮出错（压过在跑的绿）
        expect(projectRow).toContain('animate-pulse'); // 在跑动效仍在
        expect(projectRow).toContain('aria-label="有消息在排队"');
        // 形状仍是文件夹（项目没有 open / closed）—— 变的是颜色与装饰，不是形状
        expect(projectRow).toContain('lucide-folder');
    });

    it('排队中的投递在行上看得到（灰旋转，且不被读成「在跑」）', async () => {
        // 刀 2：以前 `deliveries` 的 queued / delivering（含重启后的待续跑）在界面完全看不见 ——
        // 房间看着“什么都没发生”，其实它排着队
        setDiy2Client({
            chat: {
                list: async () => chats.map((chat) => ({ ...chat, queued: chat.id === 'task:t-open' ? 2 : 0 })),
            },
            models: { list: async () => ({ providers: [] }) },
            load: async () => ({ items: [], deliveries: [], asks: [], answeredAsks: [] }),
            watch: () => () => undefined,
            drafts: {
                list: async () => ({ drafts: [] }),
                put: async () => ({ updatedAt: 0 }),
                remove: async () => ({}),
            },
        } as never);
        actions.bootstrap();
        await new Promise((resolve) => setTimeout(resolve, 100));

        const html = render();
        const queuedRow = rowOf(html, '/chat/task/t-open');
        expect(queuedRow).toContain('aria-label="有消息在排队"');
        expect(queuedRow).toContain('2 条消息在排队等 bot 接收');
        expect(queuedRow).not.toContain('animate-pulse'); // 排队 ≠ 在跑，两颗是两种语义
        // 全侧栏**只有那一颗**（没排队的行不跟风画）。用整份 html 数而不是 rowOf：
        // 历史块里的行没有 `group relative flex w-full` 这个切分点，rowOf 会切到别的行去。
        expect(html.match(/aria-label="有消息在排队"/g) ?? []).toHaveLength(1);
    });

    it('未读在行上看得见（蓝点）—— 与「等你回答」的 ? 分得开', async () => {
        setDiy2Client({
            chat: {
                list: async () => chats.map((chat) => ({ ...chat, unread: chat.id === 'task:t-open' ? 3 : 0 })),
            },
            models: { list: async () => ({ providers: [] }) },
            load: async () => ({ items: [], deliveries: [], asks: [], answeredAsks: [] }),
            watch: () => () => undefined,
            drafts: {
                list: async () => ({ drafts: [] }),
                put: async () => ({ updatedAt: 0 }),
                remove: async () => ({}),
            },
        } as never);
        actions.bootstrap();
        await new Promise((resolve) => setTimeout(resolve, 100));

        const html = render();
        const unreadRow = rowOf(html, '/chat/task/t-open');
        expect(unreadRow).toContain('aria-label="有未读消息"');
        expect(unreadRow).toContain('3 条未读');
        // 未读 ≠ 等你回答：那颗 ? 不该因为未读就冒出来
        expect(unreadRow).not.toContain('aria-label="有提问等你回答"');
        expect(html.match(/aria-label="有未读消息"/g) ?? []).toHaveLength(1);
    });

    it('上一轮出错时侧栏任务图标变红（与三级表格同一份事实）', async () => {
        setDiy2Client({
            chat: {
                list: async () => chats.map((chat) => ({ ...chat, broken: chat.id === 'task:t-open' ? 1 : 0 })),
            },
            models: { list: async () => ({ providers: [] }) },
            load: async () => ({ items: [], deliveries: [], asks: [], answeredAsks: [] }),
            watch: () => () => undefined,
            drafts: {
                list: async () => ({ drafts: [] }),
                put: async () => ({ updatedAt: 0 }),
                remove: async () => ({}),
            },
        } as never);
        actions.bootstrap();
        await new Promise((resolve) => setTimeout(resolve, 100));

        const html = render();
        expect(rowOf(html, '/chat/task/t-open')).toContain('text-destructive');
        expect(rowOf(html, '/chat/task/t-open')).toContain('上一轮出错');
        expect(html.match(/text-destructive/g) ?? []).toHaveLength(1);
    });

    it('「没送到」不再出现在侧栏（2026-11-29 用户裁：撤掉这个入口）', async () => {
        setDiy2Client({
            chat: {
                list: async () =>
                    chats.map((chat) => {
                        if (chat.id === 'task:t-open') return { ...chat, failed: 2, queued: 1 };
                        if (chat.id === 'proj:diy') return { ...chat, failed: 1 };
                        return chat;
                    }),
            },
            models: { list: async () => ({ providers: [] }) },
            load: async () => ({ items: [], deliveries: [], asks: [], answeredAsks: [] }),
            watch: () => () => undefined,
            drafts: {
                list: async () => ({ drafts: [] }),
                put: async () => ({ updatedAt: 0 }),
                remove: async () => ({}),
            },
        } as never);
        actions.bootstrap();
        await new Promise((resolve) => setTimeout(resolve, 0));

        const html = render();
        const taskRow = rowOf(html, '/chat/task/t-open');
        const projectRow = rowOf(html, '/chat/proj/diy');
        // 数据里仍然有 failed（服务端照常记账），但侧栏**不显示**它 ——
        // 用户 2026-11-29：「没送到应该已经去掉了」；它对日常使用不可行动（正文多半已经丢了）。
        expect(taskRow).not.toContain('没送到');
        expect(projectRow).not.toContain('没送到');
        // 排队还在（那是「马上要动」，与「没送到」是两件事）
        expect(taskRow).toContain('aria-label="有消息在排队"');
        // 没喂 broken 就别自己把图标染红
        expect(taskRow).not.toContain('上一轮出错');
    });

    it('rail 收起态也有未送达红叉（没有文字，靠形状 + 颜色读）', async () => {
        setDiy2Client({
            chat: {
                list: async () => chats.map((chat) => ({ ...chat, failed: chat.id === 'proj:diy' ? 1 : 0 })),
            },
            models: { list: async () => ({ providers: [] }) },
            load: async () => ({ items: [], deliveries: [], asks: [], answeredAsks: [] }),
            watch: () => () => undefined,
            drafts: {
                list: async () => ({ drafts: [] }),
                put: async () => ({ updatedAt: 0 }),
                remove: async () => ({}),
            },
        } as never);
        actions.bootstrap();
        await new Promise((resolve) => setTimeout(resolve, 0));

        const html = renderToStaticMarkup(<Sidebar {...HOST} open={false} />);
        // 紧凑态同样不显示「没送到」（这条口径在两种形态上都撤了）
        expect(html).not.toContain('没送到');
    });

    it('最后活动用紧凑相对式（刚才 / 5m / 1d），绝对时刻进 tooltip', async () => {
        const fiveMinutesAgo = Date.now() - 5 * 60_000;
        setDiy2Client({
            chat: {
                list: async () =>
                    chats.map((chat) =>
                        chat.id === 'task:t-open' ? { ...chat, lastActivityAt: fiveMinutesAgo } : chat,
                    ),
            },
            models: { list: async () => ({ providers: [] }) },
            load: async () => ({ items: [], deliveries: [], asks: [], answeredAsks: [] }),
            watch: () => () => undefined,
            drafts: {
                list: async () => ({ drafts: [] }),
                put: async () => ({ updatedAt: 0 }),
                remove: async () => ({}),
            },
        } as never);
        actions.bootstrap();
        await new Promise((resolve) => setTimeout(resolve, 100));

        const row = rowOf(render(), '/chat/task/t-open');
        expect(row).toContain('>5m<'); // 用户 2026-11-26：改回 1m / 1d 这种紧凑式
        expect(row).toContain('最后活动 20'); // tooltip 里是绝对时刻
    });

    it('每个项目行都在行上提供新建任务按钮，不依赖三点菜单或空项目占位', () => {
        const html = render();
        expect(html).toContain('aria-label="在「diy」下新建任务"');
        expect(html).not.toContain('新建任务</button>');
    });

    it('导航项是真链接（可以直接复制 / 中键新窗口）', () => {
        const html = render();
        expect(html).toContain('href="/chat/proj/diy"');
        expect(html).toContain('href="/chat/task/t-open"');
    });

    it('已关闭的任务不进项目树（避免一处任务两处出现）', () => {
        const html = render();
        // 链接只出现一次 = 只在历史区那一行（项目树里不再有它）
        expect(html.split('href="/chat/task/t-closed"').length - 1).toBe(1);
        // 未关闭的那个反过来：只在项目树里
        expect(html.split('href="/chat/task/t-open"').length - 1).toBe(1);
    });

    it('底部设置入口可选：不传就不渲染（工作台把它放在标题栏）', () => {
        expect(render()).toContain('模型设置');
        const { onOpenSettings: _omit, ...rest } = HOST;
        expect(renderToStaticMarkup(<Sidebar {...rest} />)).not.toContain('模型设置');
    });
});

// ── 置顶区（pin）────────────────────────────────────────────
describe('侧栏顶部「置顶」区', () => {
    /** 一个被 pin 的任务：与项目树里的任务同项目，用来验「挪走」而不是「复制一份」 */
    const pinnedTask: Chat = ({
	id: 'task:t-pin',
	type: 'task',
	modelKey: 'm',
	title: '天天要看的任务',
	projectId: 'proj:diy',
	status: 'open',
	pinnedAt: 2e3,
	botIds: []
});

    /** 换一份房间列表再 bootstrap（beforeEach 那份没有 pin，两处都要能各自成立） */
    async function bootWith(list: Chat[]): Promise<void> {
        setDiy2Client({
            chat: { list: async () => list, bots: async () => [] },
            models: {
                list: async () => ({ providers: [], configured: true, modelConfigPath: '', snapshotMissing: false }),
            },
            load: async () => ({ items: [], deliveries: [], asks: [], answeredAsks: [] }),
            watch: () => () => undefined,
            drafts: {
                list: async () => ({ drafts: [] }),
                put: async () => ({ updatedAt: 0 }),
                remove: async () => ({}),
            },
        } as never);
        actions.bootstrap();
        await new Promise((resolve) => setTimeout(resolve, 100));
    }

    it('被 pin 的任务在顶部单独一块，行上带项目名，项目树里不再有第二份', async () => {
        await bootWith([...chats, pinnedTask]);
        const html = render();
        // 位置：置顶块在项目树那一行**之前**（它是侧栏最上面那块）
        const pinnedAt = html.indexOf('data-sidebar-pinned');
        expect(pinnedAt).toBeGreaterThanOrEqual(0);
        expect(pinnedAt).toBeLessThan(html.indexOf('href="/chat/proj/diy"'));
        // 内容：行 + 归属 tag（从这里挪出来之后，项目名是它唯一的归属线索）
        expect(html).toContain('天天要看的任务');
        expect(html).toContain('title="项目：@diy"');
        // 去重：整个侧栏里这个链接只出现一次（不在项目树下再重复一份）
        expect(html.split('href="/chat/task/t-pin"').length - 1).toBe(1);
    });

    it('没有 pin 的任务时整块不渲染（不留一个空分组头）', () => {
        expect(render()).not.toContain('data-sidebar-pinned');
    });

    it('置顶按钮在行上，不在 ⋮ 菜单里（用户 2026-11-28：“放到外面，用的很频繁”）', async () => {
        await bootWith([...chats, pinnedTask]);
        const html = render();
        // 未置顶的行：#46 没有（fixture 里都不是 pin 的）→ 新一行带「置顶」
        expect(rowOf(html, '/chat/task/t-pin')).toContain('aria-label="取消置顶"');
        expect(rowOf(html, '/chat/task/t-open')).toContain('aria-label="置顶"');
        // 同一个动作不“在菜单里再放一份”：侧栏 HTML 里每行只有一颗置顶按钮
        expect(html.split('aria-label="取消置顶"').length - 1).toBe(1);
    });

    it('侧栏收起成 rail 时置顶的任务仍以图标可见（pin 的用处就是快切）', async () => {
        await bootWith([...chats, pinnedTask]);
        const html = renderToStaticMarkup(<Sidebar {...HOST} open={false} />);
        expect(html).toContain('data-sidebar-pinned');
        expect(html).toContain('href="/chat/task/t-pin"');
    });
});

// u84：导航栏收起成 rail 后，图标中间改显会话标题首字（区分多个房间）
describe('rail 收起态图标：会话首字（u84）', () => {
    /** SSR 出来的 HTML 里按 href 切出一段（链接起点之后的上下文） */
    function anchorOf(html: string, href: string): string {
        const index = html.indexOf(`href="${href}"`);
        return index < 0 ? '' : html.slice(index, index + 600);
    }

    it('railInitialOf 取标题首字（拉丁字母转大写）', () => {
        expect(railInitialOf({ id: 'x', type: 'task', title: '在跑的任务', botIds: [] } as Chat)).toBe('在');
        expect(railInitialOf({ id: 'x', type: 'project', name: 'diy', botIds: [] } as Chat)).toBe('D');
    });

    it('收起态每个会话行中间显示首字，不再画容器形状图标', () => {
        const html = renderToStaticMarkup(<Sidebar {...HOST} open={false} />);
        // 项目 diy → D；未关闭任务「在跑的任务」→ 在；未归属「孤儿容器」→ 孤
        expect(anchorOf(html, '/chat/proj/diy')).toContain('>D<');
        expect(anchorOf(html, '/chat/task/t-open')).toContain('>在<');
        expect(anchorOf(html, '/chat/stock-1')).toContain('>孤<');
        // 收起态不再用 lucide 形状图标充当图标
        expect(html).not.toContain('lucide-folder');
        expect(html).not.toContain('lucide-circle-dot');
    });
});

// 批 20 / u49–u50：左侧导航的 pin 两态（固定 / 悬浮）；状态只在 tooltip，不画文字
// （u50：「动态收缩」效果不好去掉；pin 按钮旁的「悬浮」文字不要了，改为 tooltip）
describe('导航态 pin 按钮', () => {
    it('固定 ↔ 悬浮两态互换（动态收缩已去掉）', () => {
        const order: NavMode[] = ['pinned', 'hover-float'];
        expect(order.map(nextNavMode)).toEqual(['hover-float', 'pinned']);
        expect(['pinned', 'hover-float']).toEqual(expect.not.arrayContaining(['hover-push']));
    });

    it('不传 onCycleNavMode 不画 pin（整页 App 保持原样）', () => {
        expect(render()).not.toContain('导航态：');
    });

    it('两态各自画出 pin 按钮与标记，悬浮态在未 hover 时按 rail 宽占位；状态只在 title（无文字）', () => {
        const modes: readonly NavMode[] = ['pinned', 'hover-float'];
        for (const mode of modes) {
            const html = renderToStaticMarkup(
                <Sidebar {...HOST} navMode={mode} onCycleNavMode={() => undefined} />,
            );
            expect(html).toContain(`data-sidebar-nav-mode="${mode}"`);
            expect(html).toContain('title="导航态：');
            // u50：pin 按钮里不再画「固定 / 悬浮」文字（状态看 tooltip）
            expect(html).not.toContain('>固定</span>');
            expect(html).not.toContain('>悬浮</span>');
        }
        const pinned = renderToStaticMarkup(
            <Sidebar {...HOST} navMode="pinned" onCycleNavMode={() => undefined} />,
        );
        expect(pinned).toContain('title="导航态：固定（点击切到悬浮态）"');
        // u72：上边栏的收起/展开按钮已删（与边缘小把手冲突，展开/收起归把手 + ⌘B）
        expect(pinned).not.toContain('收起侧栏（⌘B）');
        expect(pinned).toContain('data-agent-id="sidebar.handle"');
        const float = renderToStaticMarkup(
            <Sidebar {...HOST} navMode="hover-float" onCycleNavMode={() => undefined} />,
        );
        expect(float).toContain('title="导航态：悬浮（点击切到固定态）"');
        expect(float).not.toContain('收起侧栏（⌘B）');
        expect(float).toContain('data-sidebar-width="28"');
        expect(float).toContain('class="absolute inset-y-0 left-0 z-30');
    });
});
