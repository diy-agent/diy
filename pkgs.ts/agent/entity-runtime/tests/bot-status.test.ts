import { describe, expect, it, vi } from 'vitest';
import {
    botLastTurnOf,
    createCachedTurnLookup,
    createTurnLookup,
    needsHuman,
    outcomeOfFact,
    outcomeText,
    withTurnFact,
} from '../src/bot-status';
import { endItems } from '@diy-agent/agent';
import { openTestStore } from './test-store';
import type { Item } from '@diy-agent/agent';

let counter = 0;

/** 造一条最小可用的 item（seq 交给 appendItem 补） */
function item(partial: Partial<Item> & { type: Item['type']; data: unknown }, author?: string): Item {
    counter += 1;
    return {
        id: `i${counter}`,
        seq: 0,
        turnId: 'turn-1',
        turn: 1,
        at: 1000 + counter,
        status: 'done',
        ...(author === undefined ? {} : { author: { id: author, name: author, color: '#000', role: 'bot' } }),
        ...partial,
    } as Item;
}

const chat = (author?: string, turnId = 'turn-1'): Item => item({ type: 'chat', data: { text: 'hi' }, turnId }, author);
const notice = (kind: string, author?: string): Item => item({ type: 'notice', data: { text: kind, kind } }, author);
const errorItem = (message: string, author?: string): Item => item({ type: 'error', data: { message } }, author);

describe('lastItemPerBot', async () => {
    it('每个 bot 各取最后一条，不串房间', async () => {
        const store = openTestStore(':memory:');
        store.appendItem('r1', chat('a'));
        store.appendItem('r1', chat('b'));
        store.appendItem('r1', notice('max-tokens', 'a'));
        store.appendItem('r2', errorItem('boom', 'a'));

        const rows = store.lastItemPerBot(['r1']).sort((x, y) => x.item.seq - y.item.seq);
        expect(rows).toHaveLength(2);
        const a = rows.find((row) => row.item.author?.id === 'a');
        const b = rows.find((row) => row.item.author?.id === 'b');
        expect(a?.chatId).toBe('r1');
        expect(a?.item.type).toBe('notice');
        expect(a?.item.data).toEqual({ text: 'max-tokens', kind: 'max-tokens' });
        expect(b?.item.type).toBe('chat');
    });

    it('不给房间 = 全实例一张表', async () => {
        const store = openTestStore(':memory:');
        store.appendItem('r1', chat('a'));
        store.appendItem('r2', chat('b'));
        const chats = store.lastItemPerBot().map((row) => row.chatId);
        expect(new Set(chats)).toEqual(new Set(['r1', 'r2']));
    });

    it('没有 author 的条目不参与分组', async () => {
        const store = openTestStore(':memory:');
        store.appendItem('r1', item({ type: 'chat', data: { text: 'system' } }));
        expect(store.lastItemPerBot()).toHaveLength(0);
    });

    it('seq 是入库后的真值，不是入参里的 0', async () => {
        const store = openTestStore(':memory:');
        store.appendItem('r1', chat('a'));
        store.appendItem('r1', chat('a'));
        const [row] = store.lastItemPerBot();
        expect(row?.item.seq).toBeGreaterThan(0);
    });
});

describe('botLastTurnOf', async () => {
    it('最后一条是 error → failed 并带原文', async () => {
        const turn = botLastTurnOf('r1', errorItem('网关 500', 'a'));
        expect(turn).toMatchObject({ chatId: 'r1', botId: 'a', outcome: 'failed', message: '网关 500' });
    });

    it.each([
        ['max-tokens', 'truncated'],
        ['max-steps', 'max-steps'],
        ['content-filter', 'filtered'],
        ['tool-mismatch', 'tool-mismatch'],
    ])('notice %s → %s', (kind, outcome) => {
        expect(botLastTurnOf('r1', notice(kind, 'a'))?.outcome).toBe(outcome);
    });

    it('普通产出与作业通知都算正常结束', async () => {
        expect(botLastTurnOf('r1', chat('a'))?.outcome).toBe('done');
        expect(botLastTurnOf('r1', notice('job-done', 'a'))?.outcome).toBe('done');
    });

    it('没有 author 的条目没有「上一轮」', async () => {
        expect(botLastTurnOf('r1', chat())).toBeUndefined();
    });

    it('保留 turnId / turn / at，供表格排序', async () => {
        const turn = botLastTurnOf('r1', chat('a', 'turn-7'));
        expect(turn?.turnId).toBe('turn-7');
        expect(turn?.turn).toBe(1);
        expect(turn?.at).toBeGreaterThan(0);
    });
});

describe('outcomeOfFact / withTurnFact', async () => {
    it('轮级事实自成结局，不看 author', async () => {
        expect(outcomeOfFact(item({ type: 'error', data: { message: '网关 500' } }))).toEqual({
            outcome: 'failed',
            message: '网关 500',
        });
        expect(outcomeOfFact(notice('max-tokens'))?.outcome).toBe('truncated');
        expect(outcomeOfFact(notice('interrupted'))?.outcome).toBe('interrupted');
    });

    it('不是结局的条目返回 undefined', async () => {
        expect(outcomeOfFact(chat())).toBeUndefined();
        expect(outcomeOfFact(notice('job-done'))).toBeUndefined();
    });

    it('把那一轮的事实盖到 bot 的结局上', async () => {
        const done = botLastTurnOf('r1', chat('a'));
        expect(done?.outcome).toBe('done');
        expect(withTurnFact(done!, notice('max-tokens')).outcome).toBe('truncated');
        // 没有事实 / 事实不是结局 → 原样，不能把「正常结束」洗成别的
        expect(withTurnFact(done!, undefined).outcome).toBe('done');
        expect(withTurnFact(done!, notice('job-done')).outcome).toBe('done');
    });

    it('error 事实把原文带到 message', async () => {
        const turn = withTurnFact(
            botLastTurnOf('r1', chat('a'))!,
            item({ type: 'error', data: { message: '网关 500' } }),
        );
        expect(turn).toMatchObject({ outcome: 'failed', message: '网关 500' });
    });

    it('endItems 落的结局带 botId（归属不丢，UI 仍独立成条）', async () => {
        const [fact] = endItems(
            { type: 'max-tokens', maxOutputTokens: 100 },
            { turn: 1, turnId: 'turn-1', botId: 'chat:1' },
        );
        expect(fact?.type).toBe('notice');
        // 不带 author：UI 据此让它独立成条（timeline 的分组看 author 在不在）
        expect(fact?.author).toBeUndefined();
        expect(fact?.type === 'notice' ? fact.data.botId : undefined).toBe('chat:1');
    });
});

describe('lastItemOfBot / lastFactOfOwner —— 点查版（2026-11-28 性能修复）', async () => {
    // 为什么单独钉：`createTurnLookup` 现在是「逐 (房间, bot) 一条 seek」，
    // 判据全压在这两个方法身上 —— 它们一旦串房间 / 串 bot，红图标整个就错了。
    it('只取这一个 bot 的最后一条：不串房间、不串 bot', async () => {
        const store = openTestStore(':memory:');
        store.appendItem('r1', chat('a'));
        store.appendItem('r1', chat('b'));
        const lastA = store.appendItem('r1', chat('a'));
        store.appendItem('r2', chat('a'));

        expect(store.lastItemOfBot('r1', 'a')?.id).toBe(lastA.id);
        expect(store.lastItemOfBot('r1', 'b')?.author?.id).toBe('b');
        expect(store.lastItemOfBot('r2', 'b')).toBeUndefined();
        // 与投影版同源：同一个 (房间, bot) 取到的必须是同一条
        const projected = store.lastItemPerBot(['r1']).find((row) => row.item.author?.id === 'a');
        expect(store.lastItemOfBot('r1', 'a')?.id).toBe(projected?.item.id);
    });

    it('轮级事实按 owner 点查：botId 与老数据的 turnId 都命中，且只在该房间', async () => {
        const store = openTestStore(':memory:');
        store.appendItem('r1', item({ type: 'notice', data: { text: 'A 截断', kind: 'max-tokens', botId: 'a' } }));
        store.appendItem('r1', notice('max-steps')); // 老数据：没有 botId，owner = turn-1

        expect(store.lastFactOfOwner('r1', 'a')?.data).toEqual({ text: 'A 截断', kind: 'max-tokens', botId: 'a' });
        expect(store.lastFactOfOwner('r1', 'turn-1')?.data).toEqual({ text: 'max-steps', kind: 'max-steps' });
        expect(store.lastFactOfOwner('r2', 'a')).toBeUndefined();
        // 带 author 的 notice 不是轮级事实（与投影版同一条判据）
        store.appendItem('r1', notice('interrupted', 'a'));
        expect(store.lastFactOfOwner('r1', 'a')?.data).toMatchObject({ kind: 'max-tokens' });
    });
});

describe('lastFactPerTurn', async () => {
    // 轮级事实（endItems 落的 notice / error）不带 author —— 这正是它进不了
    // `lastItemPerBot` 的原因，也是这里必须按 turnId 单独查一圈的原因。
    it('同一轮多条只取最后一条', async () => {
        const store = openTestStore(':memory:');
        store.appendItem('r1', notice('max-tokens'));
        store.appendItem('r1', item({ type: 'notice', data: { text: 'later', kind: 'job-done' } }));
        const rows = store.lastFactPerTurn(['r1']);
        expect(rows).toHaveLength(1);
        expect(rows[0]?.item.data).toEqual({ text: 'later', kind: 'job-done' });
    });

    it('按 turnId 分开，不跨轮', async () => {
        const store = openTestStore(':memory:');
        store.appendItem('r1', notice('max-tokens'));
        store.appendItem('r1', item({ type: 'error', data: { message: 'boom' }, turnId: 'turn-2' }));
        const rows = store.lastFactPerTurn(['r1']).sort((x, y) => x.item.seq - y.item.seq);
        expect(rows.map((row) => row.item.turnId)).toEqual(['turn-1', 'turn-2']);
    });

    it('带 author 的 notice 不算轮级事实（那是 bot 自己的话）', async () => {
        const store = openTestStore(':memory:');
        store.appendItem('r1', notice('max-tokens', 'a'));
        expect(store.lastFactPerTurn(['r1'])).toHaveLength(0);
    });

    it('不给房间 = 全实例一张表', async () => {
        const store = openTestStore(':memory:');
        store.appendItem('r1', notice('max-tokens'));
        store.appendItem('r2', notice('interrupted'));
        expect(new Set(store.lastFactPerTurn().map((row) => row.chatId))).toEqual(new Set(['r1', 'r2']));
    });

    // turnId 是**房间级**的（@all 的各 bot 共享一个），所以归属不能只靠它。
    it('带 botId 时按 bot 分组：同一轮的两个 bot 各认各的', async () => {
        const store = openTestStore(':memory:');
        store.appendItem('r1', item({ type: 'notice', data: { text: 'A 截断', kind: 'max-tokens', botId: 'a' } }));
        store.appendItem('r1', item({ type: 'notice', data: { text: 'B 步数', kind: 'max-steps', botId: 'b' } }));
        const rows = store.lastFactPerTurn(['r1']).sort((x, y) => x.owner.localeCompare(y.owner));
        // 两条都是 turn-1；只按 turnId 分会塌成一条，就是张冠李戴的开始
        expect(rows.map((row) => row.owner)).toEqual(['a', 'b']);
        expect(rows.map((row) => row.item.data.kind)).toEqual(['max-tokens', 'max-steps']);
    });

    it('老数据没有 botId：owner 退回 turnId', async () => {
        const store = openTestStore(':memory:');
        store.appendItem('r1', notice('max-tokens'));
        expect(store.lastFactPerTurn(['r1'])[0]?.owner).toBe('turn-1');
    });
});

describe('needsHuman / outcomeText', async () => {
    it('只有 done 不需要人动手', async () => {
        expect(needsHuman('done')).toBe(false);
        for (const outcome of [
            'truncated',
            'max-steps',
            'filtered',
            'tool-mismatch',
            'interrupted',
            'failed',
        ] as const) {
            expect(needsHuman(outcome)).toBe(true);
        }
    });

    it('失败带原文，其余给固定文案', async () => {
        expect(outcomeText('failed', '网关 500')).toBe('失败：网关 500');
        expect(outcomeText('failed')).toBe('运行失败');
        expect(outcomeText('truncated')).toBe('被输出上限截断');
        expect(outcomeText('max-steps')).toContain('没干完，需人干预');
        expect(outcomeText('interrupted')).toBe('中断（上一轮没跑完）');
    });
});

describe('待干预（max-steps）轮级事实：跨轮保留，人响应才消解', async () => {
    const bot = 'chat:1';
    const room = 'chat:z';
    let seq = 0;
    const humanChat = (text: string, at: number, turn = 1): Item => {
        seq += 1;
        return {
            id: `h${String(seq)}`,
            seq: 0,
            turnId: `turn-${String(turn)}`,
            turn,
            at,
            status: 'done',
            author: { id: 'human:我', name: '我', color: '#000', role: 'human' },
            type: 'chat',
            data: { text },
        } as Item;
    };
    const botChat = (text: string, at: number, turn: number): Item =>
        item({ type: 'chat', data: { text }, turnId: `turn-${String(turn)}`, turn, at }, bot);
    const maxStepsFact = (at: number, turn = 1): Item =>
        item(
            {
                type: 'notice',
                data: { text: '撞到步数上限', kind: 'max-steps', botId: bot },
                turnId: `turn-${String(turn)}`,
                turn,
                at,
            },
        );

    it('新轮秒开（bot 已有新轮产出）也不把这次 max-steps 盖掉', async () => {
        const store = openTestStore(':memory:');
        store.appendItem(room, botChat('干到一半', 1_000, 1));
        store.appendItem(room, maxStepsFact(1_500, 1));
        // 第 2 轮被别的来源（job 通知 / 别的 bot）秒开，bot 已产出，还没收尾事实
        store.appendItem(room, botChat('接着干', 3_000, 2));

        const turn = await createTurnLookup(store)(room, bot);
        expect(turn?.outcome).toBe('max-steps');
        expect(turn?.turn).toBe(1);
        expect(turn?.at).toBe(1_500);
    });

    it('人之后说了话（「继续」/ 回答）⇒ 待干预消解，不再红着', async () => {
        const store = openTestStore(':memory:');
        store.appendItem(room, botChat('干到一半', 1_000, 1));
        store.appendItem(room, maxStepsFact(1_500, 1));
        store.appendItem(room, botChat('接着干', 3_000, 2));
        store.appendItem(room, humanChat('继续', 4_000, 2));

        expect((await createTurnLookup(store)(room, bot))?.outcome).toBe('done');
    });

    it('人响应后即使新轮还没产出，同轮的 max-steps 也消解', async () => {
        const store = openTestStore(':memory:');
        store.appendItem(room, botChat('干到一半', 1_000, 1));
        store.appendItem(room, maxStepsFact(1_500, 1));
        // 人已发「继续」，新一轮尚未落任何条目
        store.appendItem(room, humanChat('继续', 2_000, 2));

        expect((await createTurnLookup(store)(room, bot))?.outcome).toBe('done');
    });

    it('人没响应时同轮的 max-steps 照旧算（红图标/看门狗要有据）', async () => {
        const store = openTestStore(':memory:');
        store.appendItem(room, botChat('干到一半', 1_000, 1));
        store.appendItem(room, maxStepsFact(1_500, 1));

        expect((await createTurnLookup(store)(room, bot))?.outcome).toBe('max-steps');
    });

    it('可续的截断（max-tokens）不做跨轮保留：新轮正常就是正常', async () => {
        const store = openTestStore(':memory:');
        store.appendItem(room, botChat('说到一半', 1_000, 1));
        store.appendItem(
            room,
            item({
                type: 'notice',
                data: { text: '被输出上限截断', kind: 'max-tokens', botId: bot },
                turnId: 'turn-1',
                turn: 1,
                at: 1_500,
            }),
        );
        store.appendItem(room, botChat('接着说完了', 3_000, 2));

        expect((await createTurnLookup(store)(room, bot))?.outcome).toBe('done');
    });
});

describe('createTurnLookup —— 事实必须属于当前这一轮', async () => {
    const bot = 'chat:1';
    const chat = 'chat:x';

    it('不被旧轮带 botId 的 interrupted 盖掉（“导航图标红着，进去却没问题”）', async () => {
        // 用户 2026-11-26 报的 #29 任务分解 dag：最新一轮 job-done 退出码 0，
        // 却被几轮之前 seq 更小的 interrupted 盖成了「出错」——
        // 因为 `lastFactPerTurn` 按 owner（COALESCE(botId, turnId)）分组，
        // 一个 bot 在它那里只留一条，那条是旧轮的。
        const store = openTestStore(':memory:');
        store.appendItem(chat, item({ type: 'chat', data: { text: '结论' }, turnId: 'turn-new', turn: 95 }, bot));
        store.appendItem(
            chat,
            item({
                type: 'notice',
                data: { text: '上一轮没跑完', kind: 'interrupted', botId: bot },
                turnId: 'turn-old',
                turn: 94,
            }),
        );
        store.appendItem(
            chat,
            item({ type: 'notice', data: { text: '后台进程结束', kind: 'job-done' }, turnId: 'turn-new', turn: 95 }),
        );

        const lookup = createTurnLookup(store);
        // job-done 不是结局（`NOTICE_OUTCOMES` 里没有）→ 维持 bot 最后条目推出来的 done
        expect((await lookup(chat, bot))?.outcome).toBe('done');
    });

    it('当前轮自己的 interrupted 仍然算（红图标要有据）', async () => {
        const store = openTestStore(':memory:');
        store.appendItem(chat, item({ type: 'chat', data: { text: '说了一半' }, turnId: 'turn-1', turn: 1 }, bot));
        store.appendItem(
            chat,
            item({
                type: 'notice',
                data: { text: '没跑完', kind: 'interrupted', botId: bot },
                turnId: 'turn-1',
                turn: 1,
            }),
        );

        const lookup = createTurnLookup(store);
        expect((await lookup(chat, bot))?.outcome).toBe('interrupted');
    });

    it('同一轮的 job-done 不许把 interrupted 遮住（“一个红一个不红”的真因）', async () => {
        // 2026-11-26 实数据（任务 #29 任务分解 dag）：一轮里跑了后台作业，于是同轮落过
        // 一条 `job-done`（不带 botId → 落在 turnId 键上，seq 更大），而这一轮真正的结局
        // 是进程被杀后补写的 `interrupted`（带 botId → 落在 botId 键上）。
        // 旧实现先命中 `job-done`、`withTurnFact` 因为「不是结局」原样返回 done ——
        // 时间线上明明写着「上一轮没跑完」，导航图标却什么事都没有。
        const store = openTestStore(':memory:');
        store.appendItem(chat, item({ type: 'chat', data: { text: '开工' }, turnId: 'turn-7', turn: 7 }, bot));
        store.appendItem(
            chat,
            item({ type: 'notice', data: { text: '后台进程结束', kind: 'job-done' }, turnId: 'turn-7', turn: 7 }),
        );
        store.appendItem(
            chat,
            item({
                type: 'notice',
                data: { text: '没跑完', kind: 'interrupted', botId: bot },
                turnId: 'turn-7',
                turn: 7,
            }),
        );

        expect((await createTurnLookup(store)(chat, bot))?.outcome).toBe('interrupted');
    });

    it('被杀的那一轮 bot 一个条目都没产出时，仍然认得出中断', async () => {
        // 进程死在 bot 还什么都没写的时候：那一轮在磁盘上只有 `turn_open` 补的
        // `interrupted`（turn 8），bot 自己最后一条还停在 turn 7 ——
        // 旧实现要求 `fact.turnId === own.turnId`，永远对不上，导航条就一直当成「正常」。
        const store = openTestStore(':memory:');
        store.appendItem(chat, item({ type: 'chat', data: { text: '上一轮' }, turnId: 'turn-7', turn: 7 }, bot));
        store.appendItem(
            chat,
            item({
                type: 'notice',
                data: { text: '没跑完', kind: 'interrupted', botId: bot },
                turnId: 'turn-8',
                turn: 8,
            }),
        );

        const turn = await createTurnLookup(store)(chat, bot);
        expect(turn?.outcome).toBe('interrupted');
        expect(turn?.turn).toBe(8);
    });

    it('从没说过话的 bot：只靠轮级事实也能标出“上一轮没跑完”', async () => {
        // 新任务的第一轮就挂掉：没有 chat / 没有 tool，`lastItemPerBot` 里根本没有这个 bot
        const store = openTestStore(':memory:');
        store.appendItem(
            chat,
            item({
                type: 'notice',
                data: { text: '没跑完', kind: 'interrupted', botId: bot },
                turnId: 'turn-1',
                turn: 1,
            }),
        );

        const turn = await createTurnLookup(store)(chat, bot);
        expect(turn?.outcome).toBe('interrupted');
        expect(turn?.botId).toBe(bot);
    });

    it('末轮正常结束的 bot：不因为有旧 interrupted 事实就变红', async () => {
        // 反面：轮次更早的 interrupted 一律不许盖到后面正常结束的轮上
        const store = openTestStore(':memory:');
        store.appendItem(
            chat,
            item({
                type: 'notice',
                data: { text: '没跑完', kind: 'interrupted', botId: bot },
                turnId: 'turn-3',
                turn: 3,
            }),
        );
        store.appendItem(chat, item({ type: 'chat', data: { text: '收工' }, turnId: 'turn-9', turn: 9 }, bot));

        expect((await createTurnLookup(store)(chat, bot))?.outcome).toBe('done');
    });
});

describe('createCachedTurnLookup —— 单个 (房间, bot) 的 TTL 缓存', async () => {
    // 2026-11-26：`bots.rows` 每 1.5~2.5s 拉一次，每次都重建 turn lookup = 两条全表 json 分组；
    // 三个 agent 在跑时它们几乎不停地在跑，同连接的其它请求只能排队。
    // 2026-11-28：底层已换成点查（一条 seek，26µs），缓存也跟着从「整张投影」缩到「单点结果」。
    it('TTL 内同一个 (房间, bot) 只查一次；过期后重查', async () => {
        const store = openTestStore(':memory:');
        store.appendItem('r1', {
            id: 'i1',
            seq: 0,
            turn: 1,
            turnId: 't1',
            at: 1,
            status: 'done',
            author: { id: 'bot:1', name: 'b', color: '#fff', role: 'bot' },
            type: 'chat',
            data: { text: 'hi' },
        });
        const spy = vi.spyOn(store, 'lastItemOfBot');
        let now = 1_000_000;
        const lookup = createCachedTurnLookup(store, 5000, () => now);

        await lookup('r1', 'bot:1');
        await lookup('r1', 'bot:1'); // 同一个键：TTL 内不再查库
        expect(spy).toHaveBeenCalledTimes(1);

        await lookup('r2', 'bot:9'); // 另一个键：点缓存不共用，得真查
        expect(spy).toHaveBeenCalledTimes(2);

        now += 5001;
        await lookup('r1', 'bot:1');
        expect(spy).toHaveBeenCalledTimes(3);
        spy.mockRestore();
    });

    it('过期后能看到新落盘的数据', async () => {
        const store = openTestStore(':memory:');
        store.appendItem('r1', {
            id: 'i1',
            seq: 0,
            turn: 1,
            turnId: 't1',
            at: 1,
            status: 'done',
            author: { id: 'bot:1', name: 'b', color: '#fff', role: 'bot' },
            type: 'chat',
            data: { text: 'old' },
        });
        let now = 1_000_000;
        const lookup = createCachedTurnLookup(store, 5000, () => now);
        expect((await lookup('r1', 'bot:1'))?.turnId).toBe('t1');

        store.appendItem('r1', {
            id: 'i2',
            seq: 0,
            turn: 2,
            turnId: 't2',
            at: 2,
            status: 'done',
            author: { id: 'bot:1', name: 'b', color: '#fff', role: 'bot' },
            type: 'chat',
            data: { text: 'new' },
        });
        // 还在 TTL 内：看到的是上一份计算（这是**有意**的取舍，见 createCachedTurnLookup 的注释）
        expect((await lookup('r1', 'bot:1'))?.turnId).toBe('t1');
        now += 5001;
        expect((await lookup('r1', 'bot:1'))?.turnId).toBe('t2');
    });

    it('还在飞（未落定）的查询不看 TTL：超过 TTL 也复用同一份 promise（不雪崩）', async () => {
        let resolve!: (item: Item | undefined) => void;
        const pending = new Promise<Item | undefined>((r) => {
            resolve = r;
        });
        let calls = 0;
        const source = {
            lastItemOfBot: () => {
                calls += 1;
                return pending;
            },
            lastFactOfOwner: () => undefined,
        };
        let now = 1_000_000;
        const lookup = createCachedTurnLookup(source, 5000, () => now);
        const first = lookup('r1', 'bot:1');
        now += 10_000; // 已经超过 TTL，但上一次还没回来（store-worker 排队时就是这样）
        const second = lookup('r1', 'bot:1');
        expect(second).toBe(first);
        expect(calls).toBe(1);
        resolve(chat('bot:1'));
        await expect(first).resolves.toMatchObject({ botId: 'bot:1' });
    });

    it('onLookupMs 只报真查库那一次；命中缓存 / 搭 pending promise 的等待者不报', async () => {
        const store = openTestStore(':memory:');
        store.appendItem('r1', chat('bot:1'));
        const reported: number[] = [];
        let now = 1_000_000;
        const lookup = createCachedTurnLookup(store, 5000, () => now, {
            onLookupMs: (ms) => {
                reported.push(ms);
            },
        });
        await lookup('r1', 'bot:1');
        await lookup('r1', 'bot:1'); // TTL 内命中：不再计时
        expect(reported).toHaveLength(1);
        expect(reported[0]).toBeGreaterThanOrEqual(0);
        now += 5001;
        await lookup('r1', 'bot:1'); // 过期重查：再报一次
        expect(reported).toHaveLength(2);
    });

    it('staggerMs：不同键的到期时刻错开（不会同一毫秒整批 miss）', async () => {
        // 一次 chat.list / worker 活动投影会一口气缓存上百个 (房间, bot)；TTL 相同的话它们会在同一毫秒
        // 整批到期，下一轮轮询又整批重查 → 一次涌进 store 队列，把几十微秒的点查堵成秒级。
        // staggerMs 按 key 把到期时刻分散在 [ttl, ttl + staggerMs) 里。
        const queried: string[] = [];
        const source = {
            lastItemOfBot: (chatId: string) => {
                queried.push(chatId);
                return undefined;
            },
            lastFactOfOwner: () => undefined,
        };
        let now = 1_000_000;
        const lookup = createCachedTurnLookup(source, 5000, () => now, { staggerMs: 5000 });
        const rooms = Array.from({ length: 20 }, (_, i) => `room-${i}`);
        for (const room of rooms) await lookup(room, 'bot:1');
        expect(queried).toHaveLength(20);

        // 过了基础 TTL + 错开区间的一半：一部分键已过期重查，另一部分仍命中
        now += 5000 + 2500;
        for (const room of rooms) await lookup(room, 'bot:1');
        const secondWave = queried.length - 20;
        expect(secondWave).toBeGreaterThan(0);
        expect(secondWave).toBeLessThan(20);

        // 过了最长的错开上限（ttl + stagger）：全部过期
        now += 5000 + 5000 + 1;
        for (const room of rooms) await lookup(room, 'bot:1');
        expect(queried.length).toBe(20 + secondWave + 20);
    });
});
