// timeline.test.ts —— 时间线分组的语义契约。
//
// 两个 surface（assistant-ui / Astryx）都只读这里的输出，所以这一层就是 parity 的锚点：
// 只要这份 fixture 的分组正确，两个表面看到的消息边界、作者、工具归属就一定一致。
//
// 分组契约只有一条：**一个 bot 在同一轮里只有一条 assistant 条目**。位置 = 它在这一轮
// 的第一个条目出现的位置，之后只往里追加。所以“被别人的话／通知插开”根本不会产生第二段 ——
// 下面的用例就是钉这一点，包括条目**乱序到达**（并发 bot 的真实情形）。

import { describe, expect, it } from 'vitest';

import { buildTimeline } from '../src/timeline';
import type { Bot, Delivery, Item } from '../src/types';

const OWNER: Bot = { id: 'bot:owner', name: 'diy', color: '#111', persona: '', homeChatId: 'proj:x', modelKey: 'm' };
const HELPER: Bot = { id: 'bot:helper', name: '小满', color: '#222', persona: '', homeChatId: 'proj:x', modelKey: 'm' };
const BOTS = { [OWNER.id]: OWNER, [HELPER.id]: HELPER };

const HUMAN = { id: 'human:me', name: '我', color: '#999', role: 'human' as const };
const owner = { id: OWNER.id, name: OWNER.name, color: OWNER.color, role: 'bot' as const };
const helper = { id: HELPER.id, name: HELPER.name, color: HELPER.color, role: 'bot' as const };

function item(seq: number, patch: Partial<Item> & Pick<Item, 'type' | 'turnId' | 'data'>): Item {
    return {
        id: `i${seq}`,
        seq,
        order: seq,
        turn: 1,
        turnId: patch.turnId,
        at: 1_700_000_000_000 + seq,
        status: 'done',
        ...patch,
    } as Item;
}

describe('buildTimeline', () => {
    it('多 agent 同轮交错：一个 bot 一条，位置按首次出现，工具与文本留在同一条里', () => {
        const items: Item[] = [
            item(1, { type: 'chat', turnId: 't1', author: HUMAN, data: { text: '问题' } }),
            // 同一轮：owner 工具 → helper 文本 → owner 文本（按 order 交错）
            item(2, { type: 'tool', turnId: 't1', author: owner, data: { name: 'get_time', state: 'ok' } }),
            item(3, { type: 'chat', turnId: 't1', author: helper, data: { text: '小满回复' } }),
            item(4, { type: 'chat', turnId: 't1', author: owner, data: { text: 'diy 回复' } }),
        ];

        const entries = buildTimeline(items, [], BOTS);

        // owner 的文本被小满的话隔开，但它仍属于同一条回复 —— 不再有第二段、没有 #2 键。
        // 位置在 owner 的第一个条目（工具行）出现的地方：位置稳定优先于时间精确。
        expect(entries.map((entry) => entry.key)).toEqual(['i1', 't1:bot:owner', 't1:bot:helper']);
        expect(entries[0]?.kind).toBe('user');
        expect(entries[1]?.parts).toEqual([
            { kind: 'tool', id: 'i2', name: 'get_time', args: undefined, result: undefined, state: 'ok' },
            { kind: 'text', text: 'diy 回复' },
        ]);
        expect(entries[2]?.parts).toEqual([{ kind: 'text', text: '小满回复' }]);
    });

    it('条目乱序到达（并发 bot 交替吐字）：分组不依赖到达顺序', () => {
        // 两个 bot 同时流式：真实到达顺序会是 o1 h1 o2 h2 o3 ……
        // 但即便整批重排（order 决定位置），结果也必须一模一样 —— 一条回复不会因为
        // 中途插进别人的字而裂成两半（这就是“交错截断”没有发生空间的意思）。
        const items: Item[] = [
            item(1, { type: 'chat', turnId: 't1', author: HUMAN, data: { text: '开始' } }),
            item(2, { type: 'chat', turnId: 't1', author: owner, data: { text: 'A' } }),
            item(3, { type: 'chat', turnId: 't1', author: helper, data: { text: 'B' } }),
            item(4, { type: 'chat', turnId: 't1', author: owner, data: { text: 'A2' } }),
            item(5, { type: 'chat', turnId: 't1', author: helper, data: { text: 'B2' } }),
        ];

        const forward = buildTimeline(items, [], BOTS);
        const reversed = buildTimeline([...items].reverse(), [], BOTS);

        const shape = (entries: ReturnType<typeof buildTimeline>): unknown =>
            entries.map((entry) => [
                entry.key,
                entry.parts.map((part) => (part.kind === 'text' ? part.text : part.kind)),
            ]);
        expect(shape(forward)).toEqual([
            ['i1', ['开始']],
            ['t1:bot:owner', ['A', 'A2']],
            ['t1:bot:helper', ['B', 'B2']],
        ]);
        // 到达顺序换一遍，结果一样 —— 位置只看 order
        expect(shape(reversed)).toEqual(shape(forward));
    });

    it('顺序用 order 而不是 seq：ask 挂起后落库，卡片仍在它引发的回答之前', () => {
        // 真实会话（task-mwipls4u）的 shape：bot 先发 ask（order 20），
        // 条目要等回答完才落库（seq 30），期间用户已经插了话、通知也已写入。
        const items: Item[] = [
            item(23, { type: 'chat', turnId: 't3', author: HUMAN, order: 19, data: { text: 'ask tool问我问题' } }),
            item(24, { type: 'chat', turnId: 't3', author: HUMAN, order: 21, data: { text: '说两个字' } }),
            item(25, { type: 'notice', turnId: 't3', order: 22, data: { text: '已回答：22', kind: 'ask' } }),
            item(30, {
                type: 'tool',
                turnId: 't3',
                order: 20,
                author: owner,
                data: { name: 'ask', state: 'ok', result: '用户回答：22' },
            }),
        ];

        const entries = buildTimeline(items, [], BOTS);

        // 这里真正要钉的是「tool 条目虽然 seq=30 才落库，位置仍由 order=20 决定」——
        // 它排在 order 19 的人话之后、order 21 的人话之前，与 seq 无关。
        // 2026-11-27 晚起人的插话会把 bot 的多步**切成段**（用户要的观感），所以形状是
        // 「人话 → bot 前半段 → 人话 → …」而不是「两条人话 → bot 整段」。
        expect(entries.map((entry) => entry.kind)).toEqual(['user', 'assistant', 'user', 'notice']);
        expect(entries[0]?.parts).toEqual([{ kind: 'text', text: 'ask tool问我问题' }]);
        expect(entries[1]?.parts).toEqual([
            { kind: 'tool', id: 'i30', name: 'ask', args: undefined, result: '用户回答：22', state: 'ok' },
        ]);
        expect(entries[2]?.parts).toEqual([{ kind: 'text', text: '说两个字' }]);
    });

    it('挂轮次结账事实**不改变位置**（回归：turn_facts 让回复跳到列表末尾）', () => {
        // 2026-11-28 用户报「消息顺序不对 / 回复跑到最下面」。真因不在排序键，而在
        // `attachTurns` 排序前把条目换成了新对象（`{ ...entry, turn }`），而锚点是按**对象身份**
        // 存的 —— 换过对象的条目取不到锚点，被当成"没有锚点"排到最后。
        // 所以这里两轮都带 turn 事实，顺序必须仍是「人 → 回复 → 人 → 回复」。
        const items: Item[] = [
            item(1, { type: 'chat', turnId: 't1', author: HUMAN, data: { text: '第一问' } }),
            item(2, { type: 'chat', turnId: 't1', author: owner, data: { text: '第一答' } }),
            item(3, { type: 'chat', turnId: 't2', author: HUMAN, data: { text: '第二问' } }),
            item(4, { type: 'chat', turnId: 't2', author: owner, data: { text: '第二答' } }),
        ];

        const entries = buildTimeline(items, [], BOTS, {
            turns: {
                't1\u0000bot:owner': { endedAt: 10 },
                't2\u0000bot:owner': { endedAt: 20 },
            },
        });

        expect(entries.map((entry) => entry.kind)).toEqual(['user', 'assistant', 'user', 'assistant']);
        expect(entries.map((entry) => entry.key)).toEqual(['i1', 't1:bot:owner', 'i3', 't2:bot:owner']);
        // 结账事实仍然挂在各自那条回复上
        expect(entries[1]?.turn?.endedAt).toBe(10);
        expect(entries[3]?.turn?.endedAt).toBe(20);
    });

    it('把投递状态挂到用户消息上（失败也要显示）', () => {
        const deliveries: Delivery[] = [
            { entityId: 'proj:x', messageId: 'i1', botId: OWNER.id, state: 'delivered', updatedAt: 1 },
            {
                entityId: 'proj:x',
                messageId: 'i1',
                botId: HELPER.id,
                state: 'failed',
                updatedAt: 1,
            },
        ];
        const items: Item[] = [item(1, { type: 'chat', turnId: 't1', author: HUMAN, data: { text: 'hi' } })];

        const [entry] = buildTimeline(items, deliveries, BOTS);

        expect(entry?.deliveries).toEqual([
            { botId: OWNER.id, name: 'diy', color: '#111', state: 'delivered' },
            { botId: HELPER.id, name: '小满', color: '#222', state: 'failed' },
        ]);
    });

    it('bot 自己的失败是回复的一部分：就地显示，不把后面的字顶到前面', () => {
        // `run.failed` 的错误条目带 author。失败之后同一个 bot 在同一轮里还可能再跑一次
        // （排队中的投递带着同一个 turnId）—— 这时「失败」夹在两段话中间。
        // 如果它单独成条，位置只能是整条回复之后，读起来就是「先成功、后失败」，因果倒挂。
        const items: Item[] = [
            item(1, { type: 'chat', turnId: 't1', author: HUMAN, data: { text: 'hi' } }),
            item(2, { type: 'chat', turnId: 't1', author: owner, data: { text: 'diy' } }),
            item(3, { type: 'error', turnId: 't1', author: owner, data: { message: '调用失败' } }),
            item(4, { type: 'chat', turnId: 't1', author: owner, data: { text: '重试成功' } }),
        ];

        const entries = buildTimeline(items, [], BOTS);

        expect(entries.map((entry) => entry.kind)).toEqual(['user', 'assistant']);
        expect(entries[1]?.parts).toEqual([
            { kind: 'text', text: 'diy' },
            { kind: 'error', message: '调用失败' },
            { kind: 'text', text: '重试成功' },
        ]);
    });

    it('轮级结局（没有 author 的 error / notice）单独成条', () => {
        const items: Item[] = [
            item(1, { type: 'chat', turnId: 't1', author: HUMAN, data: { text: 'hi' } }),
            item(2, { type: 'notice', turnId: 't1', data: { text: '@小满 被激活', kind: 'mention' } }),
            item(3, { type: 'chat', turnId: 't1', author: owner, data: { text: 'diy' } }),
            item(4, { type: 'error', turnId: 't1', data: { message: '调用失败' } }),
            item(5, { type: 'chat', turnId: 't1', author: owner, data: { text: '重试成功' } }),
        ];

        const entries = buildTimeline(items, [], BOTS);

        // `endItems()` 产的结局条目没有 author：它说的是「这一轮怎么停的」，属于轮不属于回复。
        // 它本来就是这一轮的最后一句，所以排在回复之后是对的。
        // （带 author 的错误走 part，见上一条用例。）
        expect(entries.map((entry) => entry.kind)).toEqual(['user', 'notice', 'assistant', 'error']);
        expect(entries[2]?.key).toBe('t1:bot:owner');
        expect(entries[2]?.parts).toEqual([
            { kind: 'text', text: 'diy' },
            { kind: 'text', text: '重试成功' },
        ]);
        expect(entries[3]?.parts).toEqual([{ kind: 'text', text: '调用失败' }]);
    });

    it('streaming 只反映在对应条目上', () => {
        const items: Item[] = [
            item(1, { type: 'chat', turnId: 't1', author: owner, data: { text: '流' }, status: 'streaming' }),
            item(2, { type: 'chat', turnId: 't1', author: helper, data: { text: '完了' } }),
        ];

        const entries = buildTimeline(items, [], BOTS);

        expect(entries.map((entry) => entry.streaming)).toEqual([true, false]);
    });

    it('人的插话把 bot 的多步切成两段：插话夹在两段回复之间，结局挂最后一段', () => {
        // 人的插话是 next-step（并入当前轮）：bot 前半段 → 插话 → bot 后半段。
        // 以前同一 (turnId, author) 合并成一条，插话只能落在整块 bot 之后；
        // 现在按「插话代」切段，插话自己一条 entry 夹在两段之间 —— 就是用户要的「打断多步显示」。
        const items: Item[] = [
            item(1, { type: 'chat', turnId: 't1', author: HUMAN, data: { text: '问题' } }),
            item(2, { type: 'chat', turnId: 't1', author: owner, data: { text: '前半段' } }),
            item(3, { type: 'tool', turnId: 't1', author: owner, data: { name: 'bash', state: 'ok' } }),
            item(4, { type: 'chat', turnId: 't1', author: HUMAN, data: { text: '插话' } }),
            item(5, { type: 'chat', turnId: 't1', author: owner, data: { text: '后半段' } }),
        ];
        const entries = buildTimeline(items, [], BOTS, { turns: { 't1\u0000bot:owner': { endedAt: 9 } } });

        expect(entries.map((entry) => entry.kind)).toEqual(['user', 'assistant', 'user', 'assistant']);
        expect(entries[1]?.key).toBe('t1:bot:owner');
        expect(entries[1]?.parts.map((part) => (part.kind === 'text' ? part.text : part.kind))).toEqual([
            '前半段',
            'tool',
        ]);
        expect(entries[3]?.key).toBe('t1:bot:owner:1');
        expect(entries[3]?.segment).toBe(1);
        expect(entries[1]?.segment).toBeUndefined();
        expect(entries[3]?.parts).toEqual([{ kind: 'text', text: '后半段' }]);
        // 结局（页脚）只说一次，挂在最后一段上 —— 插话之后的 bot 输出
        expect(entries[1]?.turn).toBeUndefined();
        expect(entries[3]?.turn?.endedAt).toBe(9);
    });

    it('bot 的 @（notice）不切段：同轮延续仍然一条回复', () => {
        const items: Item[] = [
            item(1, { type: 'chat', turnId: 't1', author: HUMAN, data: { text: '问题' } }),
            item(2, { type: 'chat', turnId: 't1', author: owner, data: { text: '前半' } }),
            item(3, { type: 'notice', turnId: 't1', data: { text: '@小满 被激活', kind: 'mention' } }),
            item(4, { type: 'chat', turnId: 't1', author: owner, data: { text: '后半' } }),
        ];
        const entries = buildTimeline(items, [], BOTS);

        expect(entries.map((entry) => entry.kind)).toEqual(['user', 'assistant', 'notice']);
        expect(entries[1]?.parts).toEqual([
            { kind: 'text', text: '前半' },
            { kind: 'text', text: '后半' },
        ]);
    });
});

describe('提问卡片', () => {
    const items: Item[] = [
        item(1, { type: 'chat', turnId: 't1', author: HUMAN, data: { text: '开始' } }),
        item(2, { type: 'tool', turnId: 't1', author: owner, data: { name: 'ask', state: 'ok' } }),
    ];
    const request = {
        askId: 'ask-1',
        question: '用哪个方案？',
        kind: 'choice' as const,
        options: [
            { value: 'a', label: 'A' },
            { value: 'b', label: 'B' },
        ],
        toolCallId: 'call-1',
        owner: OWNER.id,
        at: 0,
    };

    it('待回答：挂在工具行下面', () => {
        const entries = buildTimeline(items, [], BOTS, { asks: [request] });
        expect(entries.at(-1)?.parts.at(-1)).toEqual({ kind: 'ask', request });
    });

    it('待答 ask 无 toolCallId/turnId（pendingRestart 那种）：最后一条 assistant 是 system 消息时不挂它（EntryView 走 SystemNotice 把 ask 吞了），改挂最近一条真 bot 回复（Work #342）', () => {
        const SYSTEM = { id: 'system:ask', name: '系统', color: '#9ca3af', role: 'system' as const };
        const withSystemTail: Item[] = [
            item(1, { type: 'chat', turnId: 't1', author: HUMAN, data: { text: '问' } }),
            item(2, { type: 'chat', turnId: 't1', author: owner, data: { text: '答复' } }),
            // 「提问已过期」的系统消息：author.role = 'system' → 渲染成 SystemNotice（只渲 text）
            item(3, { type: 'chat', turnId: 't2', author: SYSTEM, data: { text: '提问「…」已经过期。' } }),
        ];
        const pending = {
            askId: 'ask-2',
            questions: [{ id: 'q1', question: '现在重启吗？', kind: 'choice' as const }],
            owner: OWNER.id,
            at: 1_700_000_000_050,
        };
        const entries = buildTimeline(withSystemTail, [], BOTS, { asks: [pending] });
        const withAsk = entries.filter((entry) => entry.parts.some((part) => part.kind === 'ask'));
        expect(withAsk).toHaveLength(1);
        // 挂在真 bot 那条（t1:bot:owner），不是 system 那条（t2:system:ask）
        expect(withAsk[0]?.key).toBe('t1:bot:owner');
        expect(withAsk[0]?.author?.role).toBe('bot');
    });

    it('工具行滑出窗口、但那轮还在：按 turnId 挂回那条回复（不再是独立卡片）', () => {
        // turnId 是提问时盖上去的（`AskRequest.turnId`）：那一轮只要还有条目在窗口里，
        // 卡片就能回到它该在的位置 —— 不需要搜那个已经不在的工具行，也不需要另造一张条。
        const withTurn = { ...request, turnId: 't1' };
        const entries = buildTimeline(items, [], BOTS, {
            answered: [{ request: withTurn, answer: { values: ['b'] }, at: 1_700_000_000_100 }],
        });

        expect(entries.map((entry) => entry.key)).toEqual(['i1', 't1:bot:owner']);
        expect(entries[1]?.parts.at(-1)).toEqual({ kind: 'ask', request: withTurn, answer: { values: ['b'] } });
    });

    it('已回答但工具行不在窗口里：挂成独立卡片，不借用最后一条 assistant', () => {
        // toolCallId 对不上任何工具行（真实场景：那条工具行已经滑出历史窗口）→
        // 不能借用「最后一条 assistant」，否则卡片跑到时间线底部、看不出属于哪一轮
        const entries = buildTimeline(items, [], BOTS, {
            answered: [{ request, answer: { values: ['b'] }, at: 1_700_000_000_100 }],
        });
        const card = entries.at(-1);
        expect(card?.key).toBe('ask:ask-1');
        expect(card?.kind).toBe('assistant');
        expect(card?.parts).toEqual([{ kind: 'ask', request, answer: { values: ['b'] } }]);
        // 原来那条工具消息没被塞进卡片
        expect(entries.at(-2)?.parts.map((part) => part.kind)).toEqual(['tool']);
    });

    it('已回答且工具行还在：挂在那个工具行下面（不多造卡片）', () => {
        const withTool: Item[] = [
            items[0]!,
            item(2, {
                id: 'tool-call-1',
                type: 'tool',
                turnId: 't1',
                author: owner,
                data: { name: 'ask', state: 'ok' },
            }),
        ];
        const entries = buildTimeline(withTool, [], BOTS, {
            answered: [{ request, answer: { values: ['b'] }, at: 1_700_000_000_100 }],
        });
        expect(entries).toHaveLength(2);
        expect(entries.at(-1)?.parts.at(-1)).toEqual({ kind: 'ask', request, answer: { values: ['b'] } });
    });

    it('比这一窗还早的已答卡片不画（否则会浮在时间线最顶上）', () => {
        // 服务端只给最近一窗条目，但已答提问是整个房间的历史（最近 200 条）。
        // 比窗口还早的卡片在 entries 里找不到位置 → 以前会被塞到最顶上，七八条老问题卡
        // 浮在会话开头；而且它们把"第一个子节点"钉在窗口外，前插历史时滚动层判不出
        // "首条被推下去了"，于是把视口拉到末尾（用户报的"加载更早跳走"）。
        const windowItems: Item[] = [
            item(1, { type: 'chat', turnId: 't9', author: HUMAN, data: { text: '最近的' } }),
        ];
        const old = { ...request, turnId: 't-old' };
        const entries = buildTimeline(windowItems, [], BOTS, {
            answered: [{ request: old, answer: { values: ['b'] }, at: 1 }],
        });

        expect(entries.map((entry) => entry.key)).toEqual(['i1']);
    });

    it('窗口里还有位置时，已答卡片照旧按时间插在中间', () => {
        const old = { ...request, turnId: 't9' };
        const entries = buildTimeline(items, [], BOTS, {
            answered: [{ request: old, answer: { values: ['b'] }, at: 1_700_000_000_100 }],
        });

        expect(entries.some((entry) => entry.key === 'ask:ask-1')).toBe(true);
    });

    it('已失效：带上 cancelled + 原因（同样独立成卡）', () => {
        const entries = buildTimeline(items, [], BOTS, {
            answered: [{ request, cancelled: true, reason: '提问已失效', at: 1_700_000_000_100 }],
        });
        expect(entries.at(-1)?.key).toBe('ask:ask-1');
        expect(entries.at(-1)?.parts.at(-1)).toEqual({
            kind: 'ask',
            request,
            cancelled: true,
            reason: '提问已失效',
        });
    });

    it('带 turnId 的独立卡片不参与「执行中」的匹配（只认当前轮）', () => {
        // 它是**旧轮**的卡片：当前轮是 t9，不能把它当成这一轮还没说完的话
        const old = { ...request, turnId: 't-old' };
        const entries = buildTimeline([], [], BOTS, {
            answered: [{ request: old, answer: { values: ['b'] }, at: 1 }],
            speaking: [OWNER.id],
        });
        const card = entries.find((entry) => entry.key === 'ask:ask-1');
        expect(card?.turnId).toBe('t-old');
        expect(card?.waiting).toBeUndefined();
    });

    it('独立卡片不会被「谁在说话」误挂成执行中（窗口为空时 turnId 同为哨兵）', () => {
        // items 为空 ⇒ 当前轮 turnId 也是 ''，而独立卡片的 turnId 正是 '' 这个哨兵。
        // 两者一撞，那张早就有结局的老提问就会被当成这一轮的消息挂上「执行中」——
        // 用户会以为一个早已答完的问题还在跑。
        const entries = buildTimeline([], [], BOTS, {
            answered: [{ request, answer: { values: ['b'] }, at: 1_700_000_000_100 }],
            speaking: [OWNER.id],
        });
        const card = entries.find((entry) => entry.key === 'ask:ask-1');
        expect(card?.waiting).toBeUndefined();
        // 该有的「正在输入…」却不能少：没人认领的 speaking 要自己补一条
        expect(entries.at(-1)?.kind).toBe('typing');
        expect(entries.at(-1)?.author?.id).toBe(OWNER.id);
    });
});

describe('buildTimeline：附件', () => {
    it('人发的消息带附件 ⇒ user 条目原样带出来（界面靠它画图）', () => {
        const shot = {
            type: 'stored' as const,
            id: '2026-11-26/093012-abcd1234/01-shot.png',
            relPath: '2026-11-26/093012-abcd1234/01-shot.png',
            kind: 'image' as const,
            mime: 'image/png',
            bytes: 2048,
            displayName: 'shot.png',
            source: 'paste' as const,
            createdAt: 1_700_000_000_000,
            sha256: 'a'.repeat(64),
        };
        const entries = buildTimeline(
            [item(1, { type: 'chat', turnId: 't1', author: HUMAN, data: { text: '看这张', attachments: [shot] } })],
            [],
            BOTS,
        );
        expect(entries[0]?.kind).toBe('user');
        expect(entries[0]?.attachments).toEqual([shot]);
    });

    it('没有附件的消息不带这个字段（老数据形状不变）', () => {
        const entries = buildTimeline(
            [item(1, { type: 'chat', turnId: 't1', author: HUMAN, data: { text: '一句' } })],
            [],
            BOTS,
        );
        expect(entries[0]).not.toHaveProperty('attachments');
    });

    it('技能引用随 user 条目带出（u16）：只留 name/desc（给 chip），正文不在消息里', () => {
        const skills = [{ name: 'demo', desc: '演示技能' }];
        const entries = buildTimeline(
            [item(1, { type: 'chat', turnId: 't1', author: HUMAN, data: { text: '看下', skills } })],
            [],
            BOTS,
        );
        expect(entries[0]?.kind).toBe('user');
        expect(entries[0]?.skills).toEqual(skills);
        expect(entries[0]?.parts).toEqual([{ kind: 'text', text: '看下' }]);
    });
});

describe('buildTimeline：同一轮里人连发两条', () => {
    it('人的插话把 bot 切成两段：前半段在插话前、后半段在插话后（用户 2026-11-27 晚要的观感）', () => {
        const items: Item[] = [
            item(1, { type: 'chat', turnId: 't1', author: HUMAN, data: { text: '先发一段文字' } }),
            // bot 在跑（已输出前半段），人又补了一条 —— 这条就是「插话」
            item(2, { type: 'chat', turnId: 't1', author: owner, data: { text: '我先看看' } }),
            item(3, { type: 'chat', turnId: 't1', author: HUMAN, data: { text: '补一张图' } }),
            item(4, { type: 'chat', turnId: 't1', author: owner, data: { text: '图我看到了' } }),
        ];
        const entries = buildTimeline(items, [], BOTS);

        // 视觉顺序：人话 → bot 前半段 → 插话 → bot 后半段
        expect(entries.map((entry) => entry.kind)).toEqual(['user', 'assistant', 'user', 'assistant']);
        expect(entries[1]?.parts.map((part) => (part.kind === 'text' ? part.text : ''))).toEqual(['我先看看']);
        expect(entries[1]?.segment).toBeUndefined();
        expect(entries[3]?.parts.map((part) => (part.kind === 'text' ? part.text : ''))).toEqual(['图我看到了']);
        expect(entries[3]?.segment).toBe(1);
    });

    it('只有一条人的消息时顺序不变（不因为这条改动而动老行为）', () => {
        const items: Item[] = [
            item(1, { type: 'chat', turnId: 't1', author: HUMAN, data: { text: '问一句' } }),
            item(2, { type: 'chat', turnId: 't1', author: owner, data: { text: '答一句' } }),
        ];
        const entries = buildTimeline(items, [], BOTS);
        expect(entries.map((entry) => entry.kind)).toEqual(['user', 'assistant']);
    });
});

describe('压缩卡：独立轮次记录（不嵌进回复）', () => {
    const result = {
        kind: 'compaction' as const,
        origin: 'manual' as const,
        trigger: { kind: 'manual' as const, label: '手动压缩' },
        strategy: 'recall' as const,
        keepTurns: 2,
        dropped: 2,
        before: { entries: 6, chars: 4000 },
        after: { entries: 4, chars: 3000 },
        summarized: false,
        at: 12,
    };

    it('压缩卡是独立 notice 条目（带 compact 字段），不再嵌进回复的 parts', () => {
        const items: Item[] = [
            item(1, { type: 'chat', turnId: 't1', author: HUMAN, data: { text: '点压缩' } }),
            item(2, { type: 'tool', turnId: 't1', author: owner, data: { name: 'compress', state: 'ok' } }),
            item(3, {
                type: 'notice',
                turnId: 't1',
                scope: 'ui',
                data: { text: '压缩完成', kind: 'compact-result', botId: OWNER.id, compact: result },
            }),
            item(4, { type: 'chat', turnId: 't1', author: owner, data: { text: '压完了' } }),
        ];
        const entries = buildTimeline(items, [], BOTS);

        // Work #350：压缩卡独立成一条（自有 turnId 的 notice），不嵌进回复里的 parts
        const notice = entries.find((entry) => entry.kind === 'notice' && entry.compact !== undefined);
        expect(notice).toBeDefined();
        expect(notice?.compact).toEqual(result);
        const assistant = entries.find((entry) => entry.kind === 'assistant');
        expect(assistant?.parts.map((part) => part.kind)).toEqual(['tool', 'text']);
    });

    it('无摘要模式：卡先落、bot 轮后建 —— 压缩卡仍是独立条目（与到达顺序无关）', () => {
        const items: Item[] = [
            item(1, { type: 'chat', turnId: 't1', author: HUMAN, data: { text: '点压缩' } }),
            // 受理时就落了压缩卡（此时 bot 还没开跑，assistant 条目不存在）
            item(2, {
                type: 'notice',
                turnId: 't2',
                scope: 'ui',
                data: { text: '压缩完成', kind: 'compact-result', botId: OWNER.id, compact: result },
            }),
            // 自查指令（定向给 bot）→ 自查轮
            item(3, {
                type: 'notice',
                turnId: 't2',
                scope: 'self',
                data: { text: '压缩已完成', kind: 'compact-request', botId: OWNER.id },
            }),
            item(4, { type: 'chat', turnId: 't2', author: owner, data: { text: '查完了' } }),
        ];
        const entries = buildTimeline(items, [], BOTS);

        // 压缩卡仍独立一条（不嵌进 t2 的回复）
        const notice = entries.find((entry) => entry.compact !== undefined);
        expect(notice?.kind).toBe('notice');
        expect(notice?.compact).toEqual(result);
        const assistant = entries.find((entry) => entry.turnId === 't2' && entry.kind === 'assistant');
        expect(assistant).toBeDefined();
        expect(assistant?.parts.some((part) => part.kind === 'compact')).toBe(false);
    });

    it('旧形 compact-result（#1454 之前 kind:result，无 trigger / strategy / origin）不崩：退回纯文本通知，不带 compact', () => {
        const oldResult = {
            kind: 'result',
            dropped: 3,
            before: { entries: 8, chars: 9000 },
            after: { entries: 5, chars: 6000 },
            keepTurns: 2,
            reasonCode: 'context-watermark',
            at: 12,
        };
        const items: Item[] = [
            item(1, {
                type: 'notice',
                turnId: 't1',
                scope: 'ui',
                data: { text: '压缩完成', kind: 'compact-result', compact: oldResult },
            }),
        ];
        const entries = buildTimeline(items, [], BOTS);

        expect(entries.map((entry) => entry.kind)).toEqual(['notice']);
        expect(entries[0]?.compact).toBeUndefined();
        expect(entries[0]?.parts).toEqual([{ kind: 'text', text: '压缩完成' }]);
    });

    it('找不到那一轮（超出窗口 / 老数据）：退回独立 notice 行，不丢卡', () => {
        const items: Item[] = [
            item(1, {
                type: 'notice',
                turnId: 'gone',
                data: { text: '压缩完成', kind: 'compact-result', compact: result },
            }),
        ];
        const entries = buildTimeline(items, [], BOTS);

        expect(entries.map((entry) => entry.kind)).toEqual(['notice']);
        expect(entries[0]?.compact).toEqual(result);
    });
});

describe('「被停止」是发言的附属信息，不是独立一条', () => {
    it('人按的停（kind=interrupted + reason=stopped）挂到该轮发言下方', () => {
        const entries = buildTimeline(
            [
                item(1, { type: 'chat', turnId: 't1', author: HUMAN, data: { text: '干活' } }),
                item(2, { type: 'chat', turnId: 't1', author: owner, data: { text: '说了一半' } }),
                item(3, {
                    type: 'notice',
                    turnId: 't1',
                    data: { text: '你按了停止：这一轮已中止', kind: 'interrupted', reason: 'stopped', botId: OWNER.id },
                }),
            ],
            [],
            BOTS,
        );
        // 不再多出一条 notice 条目
        expect(entries.map((entry) => entry.kind)).toEqual(['user', 'assistant']);
        const assistant = entries.find((entry) => entry.kind === 'assistant');
        expect(assistant?.stopNote?.text).toContain('你按了停止');
        // 发言本身照旧在（被中止不代表内容消失）
        expect(JSON.stringify(assistant?.parts)).toContain('说了一半');
    });

    it('一句话都没产出就被停：退回独立条目（事实不能丢）', () => {
        const entries = buildTimeline(
            [
                item(1, { type: 'chat', turnId: 't1', author: HUMAN, data: { text: '干活' } }),
                item(2, {
                    type: 'notice',
                    turnId: 't1',
                    data: { text: '你按了停止', kind: 'interrupted', reason: 'stopped', botId: OWNER.id },
                }),
            ],
            [],
            BOTS,
        );
        expect(entries.map((entry) => entry.kind)).toEqual(['user', 'notice']);
    });

    it('崩溃（reason=crashed）保持独立条目：那是失败，不是"你按的停"', () => {
        const entries = buildTimeline(
            [
                item(1, { type: 'chat', turnId: 't1', author: owner, data: { text: '说到一半' } }),
                item(2, {
                    type: 'notice',
                    turnId: 't1',
                    data: { text: '上一轮没跑完（进程中断）', kind: 'interrupted', reason: 'crashed', botId: OWNER.id },
                }),
            ],
            [],
            BOTS,
        );
        expect(entries.map((entry) => entry.kind)).toEqual(['assistant', 'notice']);
        expect(entries[0]?.stopNote).toBeUndefined();
    });
});

/**
 * 2026-12-09 用户报「页面聊天事件的时序搞错了……是不是排序搞反了」——
 * 真因是**回填条目没有 `order`**（062 插了 2099 条结论，`at` 是老时间、`order` 空）。
 * 当时排序写的是 `order ?? 0`，两千多条全被当成 0，整批错位。
 *
 * 这三条钉住修好后的判据（都不是「顺手加的」，每一条都对应生产上的一条证据）。
 */
describe('缺 order 的回填条目（2026-12-09 回归）', () => {
    const T0 = 1_700_000_000_000;
    /** 一条没有 order 的条目（062 回填的形状：at 是老时间、order 空） */
    function legacy(seq: number, at: number, text: string): Item {
        return {
            id: `legacy-${seq}`,
            seq,
            // ⚠️ 没有 order
            turn: 1,
            turnId: 't-old',
            at,
            status: 'done',
            type: 'chat',
            author: undefined,
            source: { kind: 'bot', botId: OWNER.id, label: OWNER.name },
            data: { text },
        } as Item;
    }

    it('回填条目按 at 落到该在的位置，不是被当成 0 排到最前', () => {
        const items: Item[] = [
            item(1, { type: 'chat', turnId: 't1', author: HUMAN, at: T0, data: { text: '11-13 问' } }),
            item(2, { type: 'chat', turnId: 't1', author: owner, at: T0 + 1000, data: { text: '11-13 答' } }),
            item(3, { type: 'chat', turnId: 't2', author: HUMAN, at: T0 + 20_000, data: { text: '11-14 问' } }),
            // 没有 order、at 落在 11-13 和 11-14 之间
            legacy(9, T0 + 10_000, '11-13 深夜的结论（回填）'),
        ];

        const entries = buildTimeline(items, [], BOTS);
        // 从前这条会被排到 i1 之前（order ?? 0 = 0），现在它落在 i2 之后、i3 之前
        expect(entries.map((entry) => entry.key)).toEqual(['i1', 't1:bot:owner', 'i3']);
        // 而它本身不应该单独成条（见下一条）
        expect(entries.some((entry) => entry.key.includes('legacy'))).toBe(false);
    });

    it('没有 author 的 chat 回填条目不进时间线（同一句话已经显示过了）', () => {
        const items: Item[] = [
            item(1, { type: 'chat', turnId: 't1', author: HUMAN, at: T0, data: { text: '问' } }),
            item(2, { type: 'chat', turnId: 't1', author: owner, at: T0 + 1000, data: { text: '答' } }),
            legacy(9, T0 + 500, '同一轮的结论（回填）'),
        ];
        const entries = buildTimeline(items, [], BOTS);
        // 生产实测：这些条目曾造出 `turn-*:unknown`，既重复又缺 order 被排错位置
        expect(entries.map((entry) => entry.key)).not.toContain('t1:unknown');
        expect(entries).toHaveLength(2);
    });

    it('工具条目也是 scope=trace，但必须留在时间线上（别拿 scope 当过滤条件）', () => {
        const items: Item[] = [
            item(1, { type: 'chat', turnId: 't1', author: HUMAN, data: { text: '问' } }),
            {
                ...item(2, { type: 'tool', turnId: 't1', author: owner, data: { name: 'bash', state: 'ok' } }),
                scope: 'trace',
            } as Item,
        ];
        const entries = buildTimeline(items, [], BOTS);
        expect(entries[1]?.parts).toEqual([
            { kind: 'tool', id: 'i2', name: 'bash', args: undefined, result: undefined, state: 'ok' },
        ]);
    });

    it('跨 bot 消息（origin）的结构化 mentions 留在 assistant 条目上（源码信封用，复审修正）', () => {
        const mention = { kind: 'task' as const, id: 'task:t-001', number: 1, title: '任务一', status: 'open' };
        const items: Item[] = [
            item(1, {
                type: 'chat',
                turnId: 't1',
                author: helper,
                origin: { chatId: 'r2', botId: HELPER.id, name: '来源房' },
                data: { text: '看下 @1', mentions: [mention] },
            } as Item),
        ];
        const entries = buildTimeline(items, [], BOTS);
        expect(entries[0]?.kind).toBe('assistant');
        expect(entries[0]?.origin?.chatId).toBe('r2');
        expect(entries[0]?.mentions).toEqual([mention]);
    });

    it('同 id 的两条 notice 各拿各的锚点（item.id 在房间内会重复）', () => {
        // 生产实测 17 个房间 61 组重复 id（`err-1` 在 proj:diy 里就有 5 条）。
        // 锚点按 key 存的话，先写入的那条会拿到后写入的锚点，整批错位。
        const items: Item[] = [
            item(1, { type: 'chat', turnId: 't1', author: HUMAN, at: T0, data: { text: '一' } }),
            item(2, { type: 'notice', turnId: 't1', at: T0 + 100, data: { text: '早的错', kind: 'job-done' } }),
            item(3, { type: 'chat', turnId: 't2', author: HUMAN, at: T0 + 5000, data: { text: '二' } }),
            { ...item(4, { type: 'notice', turnId: 't2', at: T0 + 6000, data: { text: '晚的错', kind: 'job-done' } }), id: 'i2' } as Item,
        ];
        const entries = buildTimeline(items, [], BOTS);
        expect(entries.map((entry) => entry.key)).toEqual(['i1', 'i2', 'i3', 'i2']);
        expect(entries[1]?.parts).toEqual([{ kind: 'text', text: '早的错' }]);
        expect(entries[3]?.parts).toEqual([{ kind: 'text', text: '晚的错' }]);
    });
});
