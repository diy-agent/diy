// chat.test.ts —— 房间（BotRuntime）的领域行为。
//
// 这里不碰 HTTP、不碰 SSE、不碰真模型：用内存 sqlite + 脚本化 run。
// 要锁的是「Chat 这一个概念」：路由、回合、结论、投递、成员覆盖。

// ⚠️ 多 bot 用例已退役（2026-12-13，u269 批 1）：一房一 bot（u246）之后「一房多 bot / 开会」
// 这个前提不存在 —— `BotRuntime.members()` 现在恒为单元素。这些 `it.skip` 留着当**行为参考**，
// 等真做会议（多 bot 群聊）时按 `Bot` 的多实例编排重建；别直接删了当没发生过。

import type { JobDoneEvent } from '@diy-agent/jobs/node';
import { describe, expect, it } from 'vitest';

import type { AgentEvent, RunOptions } from '@diy-agent/agent';
import type { Store } from '../src/db';
import { TEST_PROJECT_ID, openTestStore, seedBot } from './test-store';
import type { Item, Chat } from '@diy-agent/agent';
import { BOT_A, BOT_B, HUMAN, makeChat, sleep, waitFor, type Harness } from './support/harness';

/** 房间里的「中断」轮级事实 */
const interruptedOf = (h: Harness): Item[] =>
    h.items().filter((item) => item.type === 'notice' && item.data.kind === 'interrupted');

/** 投递行上实际记的轮（`listDeliveries` 只给五个公共字段，没带 turnId，测试直接查库） */
const storedTurnIdOf = (store: Store, messageId: string): string | undefined => {
    const row = store.db
        .prepare('SELECT turn_id FROM chat_deliveries WHERE message_id = ? LIMIT 1')
        .get(messageId) as { turn_id: string | null } | undefined;
    return row?.turn_id ?? undefined;
};

/** 任务房间：`status` / `desc` 是**任务域的真列**（项目没有这两个字段） */
function taskSpec(): Chat {
    return {
        id: 'task:data-1',
        type: 'task',
        name: '任务',
        data: { status: 'open', projectId: TEST_PROJECT_ID },
        members: [],
    };
}

describe('BotRuntime', () => {
    it('成员是实例 id（`bot-<领域>`）：身份表里有实例才解析得出来', async () => {
        // 回归：2026-11-29 把成员换成实例 id 后，身份表仍只给 profile，
        // `members()` 全部落空 → 发消息抛 `chat has no bot`。
        const instanceId = 'bot-chat:1';
        const h = await makeChat({
            botId: instanceId,
            // 2026-12-09：身份就是 `bots` 行（没有出生模板了），这里直接给一行
            bots: () => [{ ...BOT_A, id: instanceId }],
        });

        expect((await h.chat.bot())?.id).toBe(instanceId);
        // quiet：只留痕、不叫醒模型 —— 成员为空时这一步就会抛错
        await h.chat.say({ text: '记一笔', author: HUMAN, quiet: true });
        expect(h.items()).toHaveLength(1);
    });

    it('没有 @：只有默认应答跑', async () => {
        const h = await makeChat();
        await h.chat.say({ text: '一句话说说', author: HUMAN });

        expect(h.runs).toEqual(['diy']);
        expect((await h.chat.deliveries()).map((d) => d.botId)).toEqual([BOT_A.id]);
        expect((await h.chat.deliveries())[0]?.state).toBe('delivered');
    });

    it.skip('', async () => {
        const h = await makeChat();
        await h.chat.say({ text: '@notes 看下这个设计', author: HUMAN });

        expect(h.runs).toEqual(['notes']);
        expect((await h.chat.deliveries()).map((d) => d.botId)).toEqual([BOT_B.id]);
    });

    it.skip('', async () => {
        const h = await makeChat();
        await h.chat.say({ text: '@all 都说说', author: HUMAN });

        expect(h.runs.sort()).toEqual(['notes', 'diy']);
        expect((await h.chat.deliveries())).toHaveLength(2);
    });

    it.skip('', async () => {
        const h = await makeChat({ reply: (bot) => `${bot.name} 的结论` });
        await h.chat.say({ text: '你先说', author: HUMAN });

        // 只有 A 跑过
        expect(h.runs).toEqual(['diy']);
        // B 的上下文里有 A 的结论，而且是 user 角色（不是 assistant）
        const context = h.chat.contextOf(BOT_B.id) ?? [];
        const text = JSON.stringify(context);
        // 结论以 chat 信封进别人的上下文：发言人写在 from（a3），不是正文前缀
        expect(text).toContain('from: agent:diy');
        expect(text).toContain('diy 的结论');
        expect(text).not.toContain('[diy 的结论]');
        expect(context.every((message) => message.role !== 'assistant')).toBe(true);
    });

    it('运行中再发消息：沿用当前 turn，时间线不乱', async () => {
        const h = await makeChat();
        const first = h.chat.say({ text: '第一句', author: HUMAN });
        await sleep(2);
        const second = h.chat.say({ text: '第二句', author: HUMAN });
        await Promise.all([first, second]);

        const turns = h
            .items()
            .filter((item) => item.type === 'chat' && item.author?.role === 'human')
            .map((item) => item.turn);
        expect(turns).toHaveLength(2);
        expect(new Set(turns).size).toBe(1);
    });

    it.skip(' > bot 覆盖；模型恒等于 bot 自己的（2026-11-27 裁：模型真源 = 人设）', async () => {
        const h = await makeChat({
            members: [
                { botId: BOT_A.id, primary: true, modelKey: 'm-member', persona: '借用视角' },
                { botId: BOT_B.id },
            ],
        });

        // 成员/房间的 modelKey 已退役：模型只认角色（bot）自己的
        expect((await h.chat.bot())?.modelKey).toBe('m-default');
        expect((await h.chat.bot())?.persona).toBe('借用视角');
        expect((await h.chat.bot())?.modelKey).toBe('m-default');
        expect((await h.chat.bot())?.persona).toBe('产品视角');
    });

    it("空的 modelKey（''）不再有继承链 —— 模型恒等于 bot 自己的", async () => {
        const h = await makeChat({
            modelKey: 'm-chat',
            members: [{ botId: BOT_A.id, primary: true, modelKey: '' }],
        });

        expect((await h.chat.bot())?.modelKey).toBe('m-default');
    });

    it('cancel：在跑的会话被中止，投递仍算已送达（失败体现在 bot 的回复上）', async () => {
        const h = await makeChat({ hang: true });
        const running = h.chat.say({ text: '会被取消', author: HUMAN });
        await sleep(3);
        h.chat.cancel();
        await running;

        expect(h.chat.busy()).toBe(false);
        // 消息确实送到了 bot 手里；被取消的是"它的回复"，不是投递
        expect((await h.chat.deliveries())[0]?.state).toBe('delivered');
    });

    it('快照是「它在干什么」的唯一读端：五个投影都是它的薄投影（u262）', async () => {
        const h = await makeChat({ hang: true });
        const running = h.chat.say({ text: '在跑', author: HUMAN });
        await waitFor(async () => h.chat.busy());

        const snap = h.chat.snapshotOf(BOT_A.id);
        expect(snap.running).toBe(true);
        expect(snap.hasWork).toBe(true);
        expect(snap.turn).toBeDefined();
        // 三个旧投影必须与快照逐项一致，不能各算各的
        expect((await h.chat.runningBots())).toEqual([BOT_A.id]);
        expect((await h.chat.runningTurns())).toEqual([{ botId: BOT_A.id, ...snap.turn! }]);
        expect((await h.chat.snapshots()).find((item) => item.botId === BOT_A.id)?.queued).toBe(0);

        h.chat.cancel();
        await running;
        expect(h.chat.snapshotOf(BOT_A.id).running).toBe(false);
        expect((await h.chat.runningBots())).toEqual([]);
    });

    it.skip('', async () => {
        const h = await makeChat();
        await h.chat.say({ text: '没有 at 的一段话', author: HUMAN, recipients: [BOT_A.id, BOT_B.id] });

        expect(h.runs.sort()).toEqual(['notes', 'diy']);
    });

    it('重启：公共日志、会话上下文都能恢复', async () => {
        const first = await makeChat();
        await first.chat.say({ text: '先讨论一轮', author: HUMAN });
        const entries = first.chat.entries().length;

        // 同一个库，新建一个 actor = 模拟重启
        const second = await makeChat({ store: first.store });
        expect(second.chat.entries()).toHaveLength(entries);
        expect(second.runs).toEqual([]); // 恢复本身不该触发运行
        // 上下文也回来了（含自己的回复和别人的结论）
        expect(JSON.stringify(second.chat.contextOf(BOT_A.id) ?? [])).toContain('diy 的回复');
    });

    it('queuedByBot：排队中的投递按成员计数（queued + delivering，给 UI 画「排队中」）', async () => {
        // 刀 2 的服务端那一半：以前 `deliveries` 的排队态在界面完全看不见，
        // 重启后的待续跑尤其 —— 房间看着没事，其实排着队
        const store = openTestStore(':memory:');
        for (const bot of [BOT_A, BOT_B]) {
            seedBot(store, { id: bot.id, type: 'project', color: bot.color, instructions: bot.persona, modelKey: bot.modelKey, reasoningEffort: null });
        }
        const item = (id: string, seq: number): Item => ({
            id,
            seq,
            order: seq,
            turn: seq,
            turnId: `turn-${seq}`,
            at: Date.now(),
            status: 'done',
            author: HUMAN,
            type: 'chat',
            data: { text: id },
        });
        store.appendItem('chat:1', item('u-1', 1));
        store.appendItem('chat:1', item('u-2', 2));
        store.appendItem('chat:1', item('u-3', 3));
        store.setDelivery({ chatId: 'chat:1', messageId: 'u-1', botId: BOT_A.id, state: 'pending' });
        // 重启残留的 `working` 在 openStore 时已被重置成 `pending`（db.ts 的 migrateDeliveryStates）
        store.setDelivery({ chatId: 'chat:1', messageId: 'u-2', botId: BOT_A.id, state: 'pending' });
        store.setDelivery({ chatId: 'chat:1', messageId: 'u-3', botId: BOT_B.id, state: 'pending' });
        // 已处理完的不算排队
        store.appendItem('chat:1', item('u-4', 4));
        store.setDelivery({ chatId: 'chat:1', messageId: 'u-4', botId: BOT_B.id, state: 'delivered' });

        const h = await makeChat({ store });
        expect(Object.fromEntries(await h.chat.queuedByBot())).toEqual({ [BOT_A.id]: 2, [BOT_B.id]: 1 });

        // 跑完一条就少一条（UI 的灰旋转跟着灭）
        store.setDelivery({ chatId: 'chat:1', messageId: 'u-1', botId: BOT_A.id, state: 'delivered' });
        expect(Object.fromEntries(await h.chat.queuedByBot())).toEqual({ [BOT_A.id]: 1, [BOT_B.id]: 1 });
    });

    it('正在跑的那条 working 不算排队（“在跑”不该被写成“排队中”）', async () => {
        // 用户 2026-11-26 报的表里一行：状态写「排队中」、结局写「中断（上一轮没跑完）」。
        // 原因：该 bot 正在跑（投递 = delivering），而 `queuedByBot` 把 delivering 也算排队。
        // 2026-11-27 状态收成 3 个后结构上不可能：`working` 就是不数。
        const h = await makeChat({ hang: true });
        void h.chat.say({ text: '跑着', author: HUMAN });
        await waitFor(async () => (await h.chat.runningBots()).length > 0);
        const runner = (await h.chat.runningBots())[0];
        expect(runner).toBeDefined();
        expect((await h.chat.queuedByBot()).get(runner!) ?? 0).toBe(0);
        h.chat.cancel();
    });

    it('连发 3 条合并成一轮：排队数只会是 0 或 3+，不会停在「2 条排队」', async () => {
        // 用户 2026-11-27 报的现象：连发几条、bot 正在跑，面板写「2 条消息排队中」，
        // 其实那 2 条就在这一轮里跑 —— 因为 pump 一次取空队列（3 条合成一轮），
        // 而旧的 `queuedByBot()` 把 working 也算上、又只给在跑的减 1。
        //
        // 状态收成 3 个（pending / working / done）后，只有 pending 计入 —— 合并进本轮的
        // 那几条是 working，结构上不会落进这个数。这里用采样锁住它：
        // **中间态不允许出现 1 或 2**（那是「3 减 1」的旧算法痕迹）。
        const slow = async function* (input: RunOptions): AsyncIterable<AgentEvent> {
            const turnId = input.turnId ?? 'turn';
            yield { seq: 1, type: 'run.started', turnId, messageId: 'm-slow' };
            await sleep(150);
            yield { seq: 2, type: 'run.finished', turnId, finishReason: 'stop', steps: 1, maxOutputTokens: 0 };
            yield { seq: 3, type: 'run.completed', turnId };
        };
        const h = await makeChat({ run: slow });
        // 第一条：让它先跑起来
        void h.chat.say({ text: '第一条', author: HUMAN });
        await waitFor(async () => (await h.chat.runningBots()).length > 0);
        const bot = (await h.chat.runningBots())[0]!;

        const samples: number[] = [];
        const timer = setInterval(() => {
            void h.chat.queuedByBot().then((queued) => {
                samples.push(queued.get(bot) ?? 0);
            });
        }, 15);
        // kind:'system' 不走 steer（steer 会直接并进当前轮 = working）→ 真进队列当 pending
        void h.chat.say({ text: 'a', author: HUMAN, kind: 'system' });
        void h.chat.say({ text: 'b', author: HUMAN, kind: 'system' });
        void h.chat.say({ text: 'c', author: HUMAN, kind: 'system' });
        await waitFor(async () => (await h.chat.runningBots()).length === 0 && (await h.chat.queuedByBot()).size === 0, 5000);
        clearInterval(timer);

        expect(samples.filter((n) => n === 1 || n === 2)).toEqual([]);
        // 而且确实看到过「3 条在等」——否否则上面那条断言就成了空转
        expect(samples.some((n) => n >= 3), JSON.stringify(samples)).toBe(true);
    });

    it('崩溃恢复：未送达的投递重新投一遍', async () => {
        const store = openTestStore(':memory:');
        for (const bot of [BOT_A, BOT_B]) {
            seedBot(store, { id: bot.id, type: 'project', color: bot.color, instructions: bot.persona, modelKey: bot.modelKey, reasoningEffort: null });
        }
        const userItem: Item = {
            id: 'u-crash-1',
            seq: 1,
            order: 1,
            turn: 1,
            turnId: 'turn-crash',
            at: Date.now(),
            status: 'done',
            author: HUMAN,
            type: 'chat',
            data: { text: '崩溃前发出去、还没送达的消息' },
        };
        store.appendItem('chat:1', userItem);
        store.setDelivery({
            chatId: 'chat:1',
            messageId: userItem.id,
            botId: BOT_A.id,
            state: 'pending',
            mode: 'human',
            turn: 1,
            turnId: 'turn-crash',
        });

        const h = await makeChat({ store });
        expect(h.runs).toEqual([]);
        void (await h.chat.recover());
        await waitFor(async () => (await h.chat.deliveries())[0]?.state === 'delivered');
        expect(h.runs).toEqual(['diy']);
    });

    it('崩溃恢复：投递自带正文时，不用回 items 也能重投（2026-11-28）', async () => {
        const store = openTestStore(':memory:');
        seedBot(store, { id: BOT_A.id, type: 'project', domainId: 'chat:1', color: BOT_A.color, instructions: BOT_A.persona, modelKey: BOT_A.modelKey, reasoningEffort: null });
        // **故意不 appendItem**：正文只在投递行里。以前这条路必判「取不到正文」
        store.setDelivery({
            chatId: 'chat:1',
            messageId: 'u-self-contained',
            botId: BOT_A.id,
            state: 'pending',
            text: '正文在投递里',
            mode: 'human',
            turn: 1,
            turnId: 'turn-self',
        });

        const h = await makeChat({ store });
        void (await h.chat.recover());
        await waitFor(async () => (await h.chat.deliveries())[0]?.state === 'delivered');
        expect(h.runs).toEqual(['diy']);
    });

    it.skip('：前一条跑到收尾，后一条才开始（不一起冲网关）', async () => {
        // 判据只能靠「第一个卡着时第二个有没有开始」：一起排出去的话，第二轮的 run
        // 会在第一个还没收尾时就 push 进 started，这一条就红了（2026-11-25 的那次一屏 429）。
        const store = openTestStore(':memory:');
        for (const bot of [BOT_A, BOT_B]) {
            seedBot(store, { id: bot.id, type: 'project', color: bot.color, instructions: bot.persona, modelKey: bot.modelKey, reasoningEffort: null });
        }
        const item = (id: string, seq: number, text: string): Item => ({
            id,
            seq,
            order: seq,
            turn: seq,
            turnId: `turn-${seq}`,
            at: Date.now(),
            status: 'done',
            author: HUMAN,
            type: 'chat',
            data: { text },
        });
        store.appendItem('chat:1', item('u-1', 1, '第一句'));
        store.appendItem('chat:1', item('u-2', 2, '第二句'));
        store.setDelivery({
            chatId: 'chat:1',
            messageId: 'u-1',
            botId: BOT_A.id,
            state: 'pending',
            turn: 1,
            turnId: 'turn-1',
        });
        store.setDelivery({
            chatId: 'chat:1',
            messageId: 'u-2',
            botId: BOT_B.id,
            state: 'pending',
            turn: 2,
            turnId: 'turn-2',
        });

        const started: string[] = [];
        let release: (() => void) | undefined;
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        const run = async function* (input: RunOptions): AsyncIterable<AgentEvent> {
            started.push(input.bot.name);
            const turnId = input.turnId ?? 'turn';
            const messageId = `msg-${started.length}`;
            yield { seq: 1, type: 'run.started', turnId, messageId };
            // 第一轮故意卡在这里：并行的实现会把第二轮也放出去
            if (started.length === 1) await gate;
            yield { seq: 2, type: 'text.delta', messageId, delta: `${input.bot.name} 的回复` };
            yield { seq: 3, type: 'run.finished', turnId, finishReason: 'stop', steps: 1, maxOutputTokens: 0 };
            yield { seq: 4, type: 'message.completed', messageId };
            yield { seq: 5, type: 'run.completed', turnId };
        } as (input: RunOptions) => AsyncIterable<AgentEvent>;

        const h = await makeChat({ store, run });
        void (await h.chat.recover());
        await waitFor(async () => started.length === 1);
        await sleep(5);
        expect(started).toHaveLength(1); // 第一个还卡着，第二个没动

        release!();
        await waitFor(async () => started.length === 2);
        expect(started).toEqual(['diy', 'notes']);
    });

    it('running 事件：谁在说话由房间广播，结束时清空', async () => {
        const h = await makeChat();
        await h.chat.say({ text: '说一句', author: HUMAN });

        const runningNow = (): string[][] =>
            h.events
                .filter((event) => event.kind === 'running')
                .map((event) => (event as { botIds: string[] }).botIds);
        await waitFor(() => (runningNow().at(-1) ?? []).length === 0);
        const running = runningNow();
        expect(running[0]).toEqual([BOT_A.id]);
        expect(running.at(-1)).toEqual([]);
    });

    it('turn.end 事件：把「这一轮为什么结束」广播给客户端（页脚用它）', async () => {
        const h = await makeChat();
        await h.chat.say({ text: '说一句', author: HUMAN });

        const ends = h.events.filter((event) => event.kind === 'turn.end');
        expect(ends).toHaveLength(1);
        const end = ends[0] as { botId: string; turnId: string; reason: { type: string } };
        expect(end.botId).toBe(BOT_A.id);
        expect(end.turnId).not.toBe('');
        expect(end.reason.type).toBe('completed');
    });

    it('turn.end 也广播"被截断"：页脚与时间线都据此说话', async () => {
        // 脚本 run 直接给 length：判据要在这里说出真话（不是"完成"）
        const h = await makeChat({
            run: async function* (input) {
                const turnId = input.turnId ?? 'turn';
                yield { seq: 1, type: 'run.started', turnId, messageId: 'msg-1' };
                yield { seq: 2, type: 'text.delta', messageId: 'msg-1', delta: '半句话' };
                yield {
                    seq: 3,
                    type: 'run.finished',
                    turnId,
                    finishReason: 'length',
                    steps: 1,
                    maxOutputTokens: 8192,
                };
                yield { seq: 4, type: 'message.completed', messageId: 'msg-1' };
                yield { seq: 5, type: 'run.completed', turnId };
            },
        });
        await h.chat.say({ text: '写长一点', author: HUMAN });

        const end = h.events.find((event) => event.kind === 'turn.end') as
            | { reason: { type: string; maxOutputTokens?: number } }
            | undefined;
        expect(end?.reason.type).toBe('max-tokens');
        expect(end?.reason.maxOutputTokens).toBe(8192);
        // 结论不公开：截断的话不能进公共日志
        expect(h.items().some((item) => item.type === 'notice')).toBe(true);
    });

    it('开轮广播开始时刻，收轮给同一对时刻（消息头与结算行不许各算一次）', async () => {
        const h = await makeChat();
        await h.chat.say({ text: '你好', author: HUMAN });

        const start = h.events.find((event) => event.kind === 'turn.start') as
            | { startedAt: number; turnId: string }
            | undefined;
        const end = h.events.find((event) => event.kind === 'turn.end') as
            | { startedAt?: number; endedAt?: number; reason: { steps?: number } }
            | undefined;
        expect(start?.startedAt).toBeTypeOf('number');
        // 同一轮：开始时刻必须是**同一个值**（不是各自 Date.now()）
        expect(end?.startedAt).toBe(start?.startedAt);
        expect(end?.endedAt).toBeGreaterThanOrEqual(start!.startedAt);
    });

    it('runningTurns 只用在跑的成员（收轮后不留残留）', async () => {
        const h = await makeChat({ hang: true });
        void h.chat.say({ text: '跑一会', author: HUMAN });
        await waitFor(async () => (await h.chat.runningBots()).length > 0);

        const live = (await h.chat.runningTurns());
        expect(live.length).toBeGreaterThan(0);
        expect(live.every((row) => row.startedAt <= Date.now())).toBe(true);

        h.chat.cancel();
        await waitFor(async () => (await h.chat.runningBots()).length === 0);
        expect((await h.chat.runningTurns())).toEqual([]);
    });

    it.skip('', async () => {
        const h = await makeChat({ hang: true });
        const turn = h.chat.say({ text: '@all 都说说', author: HUMAN });
        await sleep(5);
        expect((await h.chat.runningBots()).sort()).toEqual([BOT_A.id, BOT_B.id].sort());

        h.chat.cancel({ botId: BOT_A.id });
        await sleep(5);
        // A 已停，B 还在跑
        expect((await h.chat.runningBots())).toEqual([BOT_B.id]);

        h.chat.cancel();
        await turn;
        expect((await h.chat.runningBots())).toEqual([]);
    });

    it('改 data：浅合并并落库（重启后任务状态 / 工作目录还在）', async () => {
        const h = await makeChat({ spec: taskSpec() });
        // 2026-12-06 起 status 只认 open / closed（三态的 doing 会被 writeWork 拒掉），
        // 这条用例本来测的是「data 浅合并 + 落库」，换个合法值即可，语义不变。
        // 2026-12-21：summary / body 已删（模块 / 描述不再是任务列，不落库）→ 用 dir
        // （task.dir，旧名 workspace）这个真落库的字段钉同一件事。
        (await h.chat.update({ data: { status: 'closed', dir: '/tmp/做到能跑' } }));

        expect(h.chat.spec.data).toMatchObject({ status: 'closed', dir: '/tmp/做到能跑' });
        // 重启：status / dir 已经是 tasks 的列，拼回 Chat 时同名同义
        const again = await h.rebuild();
        expect(again.chat.spec.data).toMatchObject({ status: 'closed', dir: '/tmp/做到能跑' });
    });

    it('改 data：null = 删掉这个键（dir bot 房：清空 workSpecId 后投影里整键消失）', async () => {
        // 批 11 / u43：task 房已退场（Work 没有自己的 Chat）——用 project 房（dir bot 房）钉同一件事
        const store = openTestStore();
        store.saveProject({ id: 'proj:null-key', name: '项目', dir: '/tmp/x', workSpecId: 'dev', createdAt: 1 });
        const spec: Chat = {
            id: 'proj:null-key',
            type: 'project',
            data: { name: '项目', dir: '/tmp/x', workSpecId: 'dev' },
            botId: BOT_A.id,
        };
        const h = await makeChat({ spec, store });
        (await h.chat.update({ data: { workSpecId: null } }));
        expect('workSpecId' in h.chat.spec.data).toBe(false);
        // workSpecId 清空 = NULL 列：重载后投影里仍然没有这个键
        const again = await h.rebuild();
        expect('workSpecId' in again.chat.spec.data).toBe(false);
    });

    it('stop：删容前把还在跑的会话停掉（不往已删的房间里写）', async () => {
        const h = await makeChat({ hang: true });
        void h.chat.say({ text: '跑一会', author: HUMAN });
        await waitFor(async () => (await h.chat.runningBots()).length > 0);

        h.chat.stop();
        await waitFor(async () => !h.chat.busy());
        expect((await h.chat.runningBots())).toEqual([]);
    });

    it.skip('（能读到此前结论）', async () => {
        const h = await makeChat();
        await h.chat.say({ text: '先讨论一轮', author: HUMAN });
        await sleep(0);

        // B 在第一次 say 时就建了 session 并 ingest 过，这里验证结论确实进去了
        expect(JSON.stringify(h.chat.contextOf(BOT_B.id) ?? [])).toContain('from: agent:diy');
    });

    describe('压缩（Work #348：找回记忆 / 摘要同一套 compactor，区别只在策略）', () => {
        it('摘要（strategy=summary，Work #350）：直接压 —— 不走旧「叫醒写检查点」链，摘要成功不注入自查', async () => {
            /** force = 手动/工具执行路径；记录摘要策略被直接调用过几次 */
            const forces: Array<{ force?: boolean; entries: number }> = [];
            const h = await makeChat({
                compactor: {
                    name: 'test-summary',
                    compact: async (input) => {
                        if (input.force !== true) return null;
                        forces.push({ force: true, entries: input.entries.length });
                        if (input.entries.length < 2) return null;
                        return {
                            entries: input.entries.slice(-1),
                            dropped: input.entries.length - 1,
                            removedEntries: input.entries.slice(0, -1),
                            summarized: true,
                            summary: '检查点摘要',
                        };
                    },
                },
            });
            // 先造几轮历史（够长，超过 MIN_FORCE_SAVED_TOKENS 才不算「压了没省」）
            await h.chat.say({ text: `第零轮：${'x'.repeat(2000)}`, author: HUMAN });
            await h.chat.say({ text: `第一轮：${'y'.repeat(2000)}`, author: HUMAN });
            const runsBefore = h.runs.length;

            const { requestId } = await (await h.chat.compact(BOT_A.id, { keepTurns: 2, strategy: 'summary' }));
            expect(requestId).not.toBe('');

            // 直接压：摘要策略被 force 调用过一次（不是「受理只发消息、等 bot 那一轮调工具」）
            expect(forces.length).toBe(1);
            // 结论卡落盘；不再有「要开始压缩了」的旧指令卡
            const result = h.items().find((item) => item.type === 'notice' && item.data.kind === 'compact-result');
            expect(result).toBeDefined();
            expect(result?.type === 'notice' ? result.data.text : '').toContain('摘要');
            expect(h.items().some((item) => item.type === 'notice' && item.data.kind === 'compact-request')).toBe(false);
            // 摘要成功 ⇒ 不注入自查、也不叫醒 bot
            expect(h.runs.length).toBe(runsBefore);
        });

        it('自动压缩（轮首水位）也落一张结论卡，与手动同形、带 auto 标记', async () => {
            // 小窗口（2k ⇒ 触发线 0.9×2k=1800 token）：默认 1M 窗口下永远摸不到
            const h = await makeChat({ windowTokens: 2_000 });
            // 前两轮把 transcript 堆过触发线（只有 1 轮时切点会落到第一条 user ⇒ 压不动）
            await h.chat.say({ text: `第零轮：${'x'.repeat(6000)}`, author: HUMAN });
            await waitFor(async () => h.runs.length >= 1);
            await h.chat.say({ text: `第一轮：${'y'.repeat(6000)}`, author: HUMAN });
            await waitFor(async () => h.runs.length >= 2);
            // 第三轮在轮首自动压（没人点过压缩按钮）
            await h.chat.say({ text: `第二轮：${'z'.repeat(6000)}`, author: HUMAN });
            await waitFor(async () => h.items().some((item) => item.type === 'notice' && item.data.kind === 'compact-result'));

            const result = h.items().find((item) => item.type === 'notice' && item.data.kind === 'compact-result');
            expect(result).toBeDefined();
            if (result === undefined || result.type !== 'notice') return;
            const compact = result.data.compact;
            expect(compact?.kind).toBe('compaction');
            if (compact?.kind !== 'compaction') return;
            // 同一张卡，只是多一个「自动」标记 + 触发信息（Work #350）：dropped / before / after 都照常给
            expect(compact.origin).toBe('auto');
            expect(compact.trigger.kind).toBe('context-watermark');
            expect(compact.dropped).toBeGreaterThan(0);
            expect(compact.before.entries).toBeGreaterThan(compact.after.entries);
            // 没落的那个方向：手动请求卡（人没点过）
            expect(h.items().some((item) => item.type === 'notice' && item.data.kind === 'compact-request')).toBe(
                false,
            );
        }, 15_000);

        it('找回记忆（recall）：先压（卡立即落）再发自查指令，不用原历史再跑一次请求', async () => {
            const h = await makeChat();
            // 先造几轮历史，让折叠真能发生
            await h.chat.say({ text: '第零轮', author: HUMAN });
            await h.chat.say({ text: '第一轮', author: HUMAN });
            await h.chat.say({ text: '第二轮', author: HUMAN });

            await (await h.chat.compact(BOT_A.id, { keepTurns: 1 }));

            // Work #350：一张结构化压缩卡（指令区与元内容分开）；指令区 = 自查指令
            const items = h.items();
            const result = items.find((item) => item.type === 'notice' && item.data.kind === 'compact-result');
            expect(result).toBeDefined();
            if (result === undefined || result.type !== 'notice') return;
            const compact = result.data.compact;
            expect(compact?.kind).toBe('compaction');
            if (compact?.kind !== 'compaction') return;
            expect(compact.strategy).toBe('recall');
            expect(compact.dropped).toBeGreaterThan(0);
            // 指令区是「已压缩 + 去自查」，不再要求写摘要/调工具
            expect(compact.instruction).toContain('压缩已完成');
            expect(compact.instruction).toContain('不要调用 compress 工具');
            expect(compact.instruction).toContain('当前聚焦');
            expect(compact.instruction).toContain('目标');
            expect(compact.instruction).toContain('已定决策');
            expect(compact.instruction).toContain('原样保留');
            expect(result.data.text).toBe(compact.instruction);
            // bot 仍被叫醒（自查那一轮）
            await waitFor(async () => h.runs.length > 0);
        });

        it('**默认**就是找回记忆（不传 strategy 也走「折叠 + 自查」那条路，Work #350）', async () => {
            const h = await makeChat();
            // 先造几轮历史，让折叠真能发生（受理本身不压，压的是受理那一瞬的会话）
            await h.chat.say({ text: '第零轮', author: HUMAN });
            await h.chat.say({ text: '第一轮', author: HUMAN });
            await h.chat.say({ text: '第二轮', author: HUMAN });

            await (await h.chat.compact(BOT_A.id, { keepTurns: 0 }));

            const notice = h.items().find((item) => item.type === 'notice' && item.data.kind === 'compact-result');
            expect(notice).toBeDefined();
            if (notice === undefined || notice.type !== 'notice') return;
            const compact = notice.data.compact;
            expect(compact?.kind).toBe('compaction');
            if (compact?.kind !== 'compaction') return;
            // 默认 strategy = recall：走「折叠 + 自查」那条路（有指令区、无摘要）
            expect(compact.strategy).toBe('recall');
            expect(compact.summarized).toBe(false);
            expect(compact.instruction).toBeDefined();
            // 默认 0 轮：指令里说保留 0 轮
            expect(compact.keepTurns).toBe(0);
        });

        it('recall 且没东西可压：只落一条「没有可压缩的内容」，不叫醒', async () => {
            const h = await makeChat();

            await (await h.chat.compact(BOT_A.id, { keepTurns: 5 }));

            const none = h.items().find((item) => item.type === 'notice' && item.data.kind === 'compact-none');
            expect(none).toBeDefined();
            expect(h.runs).toEqual([]);
        });

        it('compactEstimate：只读，对比预测（不压缩 vs 当前选项）含固定开销', async () => {
            const h = await makeChat();
            await h.chat.say({ text: '一句话', author: HUMAN });

            const estimate = (await h.chat.compactEstimate(BOT_A.id, { keepTurns: 2 }));

            expect(estimate.tokens).toBeGreaterThan(0);
            expect(estimate.retainedTokens).toBeLessThanOrEqual(estimate.tokens);
            expect(estimate.foldTokens).toBe(Math.max(0, estimate.tokens - estimate.retainedTokens));
            // 每请求固定开销（system+tools）必须算进去——旧预算没算它，才把下个请求算成 0 tok
            expect(estimate.fixedTokens).toBeGreaterThan(0);
            expect(estimate.noCompress.tokens).toBe(estimate.fixedTokens + estimate.tokens);
            expect(estimate.nextTokens).toBeGreaterThan(estimate.fixedTokens + estimate.retainedTokens);
            // 保留 0 轮：retained 0，但仍有一笔固定开销 + 说明/指令（不再是 0 tok ≈ $0）
            const off = (await h.chat.compactEstimate(BOT_A.id, { keepTurns: 0 }));
            expect(off.retainedTokens).toBe(0);
            expect(off.nextTokens).toBeGreaterThan(off.fixedTokens);
            // 摘要（strategy=summary，Work #350）：一次摘要调用 —— 输入 ≈ 被折掉那段 + 提示词开销，
            // 不再夸张到「2 次全上下文请求」（那是旧「叫醒写检查点」链的预估）
            const summary = (await h.chat.compactEstimate(BOT_A.id, { keepTurns: 2, strategy: 'summary' }));
            // 输入 = 被折掉那段 + 摘要提示词（900）+ 输出摘要草稿（1500）—— 不再是 2 次全上下文请求
            expect(summary.compress.tokens).toBe(summary.foldTokens + 2400);
            // 压缩后下一请求 = 固定开销 + 保留区 + 摘要正文（大于保留区）
            expect(summary.nextTokens).toBeGreaterThan(summary.fixedTokens + summary.retainedTokens);
        });

        it('清零（strategy=reset）：上下文清空、不摘要、不发自查指令、不叫醒 bot（2026-12-16）', async () => {
            const h = await makeChat();
            await h.chat.say({ text: '第零轮', author: HUMAN });
            await h.chat.say({ text: '第一轮', author: HUMAN });
            expect((await h.chat.sessionInfo())?.stats.entries ?? 0).toBeGreaterThan(0);
            const runsBefore = h.runs.length;

            await (await h.chat.compact(BOT_A.id, { strategy: 'reset' }));

            // 截断：上下文一条不留（也不留「已折叠」说明），下一轮从零开始
            expect((await h.chat.sessionInfo())?.stats.entries ?? 0).toBe(0);
            expect(h.chat.contextOf(BOT_A.id) ?? []).toEqual([]);
            const items = h.items();
            expect(items.some((item) => item.type === 'notice' && item.data.kind === 'compact-reset')).toBe(true);
            expect(items.some((item) => item.type === 'notice' && item.data.kind === 'compact-request')).toBe(false);
            expect(items.some((item) => item.type === 'notice' && item.data.kind === 'compact-result')).toBe(false);
            // 不叫醒：没有新开一轮
            expect(h.runs.length).toBe(runsBefore);
        });

        it('bot 不在房间 ⇒ 抛（RPC 侧转成 error 广播）', async () => {
            const h = await makeChat();
            await expect(h.chat.compact('bot:gone')).rejects.toThrow('bot not in chat');
        });
    });
});

describe('中断的轮次', () => {
    // 「这一轮开了、还没收尾」靠 turn_open 表记：turn.start 写一行、turn.end 销掉。
    // 进程在这中间被杀，磁盘上就只剩那行标记 —— 重启时据此补一条轮级事实。
    it('跑完一轮：turn_open 不留痕', async () => {
        const h = await makeChat();
        await h.chat.say({ text: '一句话', author: HUMAN });
        expect(h.store.openTurns(h.spec.id)).toEqual([]);
    });

    it('跑着的时候有标记，openTurns 能读到它', async () => {
        const h = await makeChat({ hang: true });
        void h.chat.say({ text: '跑着', author: HUMAN });
        await waitFor(async () => h.store.openTurns(h.spec.id).length > 0);
        const opens = h.store.openTurns(h.spec.id);
        expect(opens.map((open) => open.botId)).toEqual([BOT_A.id]);
        expect(opens[0]?.turnId).toBeTruthy();
        h.chat.cancel();
    });

    it('重启时残留的开轮补一条 interrupted 事实并销标记', async () => {
        const h = await makeChat();
        h.store.openTurn(h.spec.id, { botId: BOT_A.id, turn: 3, turnId: 'turn-crashed', at: 1_700_000_000_000 });
        const restarted = await h.rebuild();

        const facts = restarted.items().filter((it) => it.type === 'notice' && it.data.kind === 'interrupted');
        expect(facts).toHaveLength(1);
        // 四条性质：归那一轮的 turnId / 不带 author（轮级事实）/ 归属记在 botId / 标记已销
        expect(facts[0]?.turnId).toBe('turn-crashed');
        expect(facts[0]?.author).toBeUndefined();
        expect(facts[0]?.type === 'notice' ? facts[0].data.botId : undefined).toBe(BOT_A.id);
        // 与「人按的停」分开：进程中断算失败（`data.reason`），kind 仍走 interrupted（索引/撤销都认它）
        expect(facts[0]?.type === 'notice' ? facts[0].data.reason : undefined).toBe('crashed');
        // at 是「发现时刻」而非轮开始时刻：order 已经把它排在末尾，时间得跟位置一致
        expect(facts[0]?.at).toBeGreaterThan(1_700_000_000_000);
        expect(restarted.store.openTurns(h.spec.id)).toEqual([]);
    });

    it('成员已不在房间：只销标记，不补事实', async () => {
        const h = await makeChat();
        h.store.openTurn(h.spec.id, { botId: 'bot:gone', turn: 1, turnId: 'turn-x', at: 1 });
        const restarted = await h.rebuild();

        expect(restarted.items().filter((it) => it.type === 'notice' && it.data.kind === 'interrupted')).toHaveLength(
            0,
        );
        expect(restarted.store.openTurns(h.spec.id)).toEqual([]);
    });

    it('没有残留标记时重启不写任何事实', async () => {
        const h = await makeChat();
        const before = h.items().length;
        const restarted = await h.rebuild();
        expect(restarted.items()).toHaveLength(before);
    });

    // 现实里最常见的那种「崩溃」其实是重启：diy 恢复了会按原 turn 号重放还挂在
    // queued / delivering 的投递（见 BotRuntime.recover），那一轮马上就续跑了。
    // 对它报「没跑完」会得到一条与自己后面内容矛盾的提示，而且因为续跑完成不产条目，
    // 这条 notice 会永远坐在「该轮最后一条轮级事实」的位置上，把 bot 永久标成中断。
    it('还挂着待重放投递的轮不算中断：不补事实、标记留给续跑收口', async () => {
        const h = await makeChat();
        h.store.openTurn(h.spec.id, { botId: BOT_A.id, turn: 3, turnId: 'turn-resume', at: 1_700_000_000_000 });
        h.store.setDelivery({
            chatId: h.spec.id,
            messageId: 'msg-resume',
            botId: BOT_A.id,
            state: 'working',
            turn: 3,
            turnId: 'turn-resume',
        });
        const restarted = await h.rebuild();

        expect(interruptedOf(restarted)).toHaveLength(0);
        // 标记不销：由续跑的 turn.end 销；万一续跑没成（投递变 failed）就不在 pending 里了，
        // 下次启动走正经分支 —— 真中断晚一个启动周期报，不会丢
        expect(restarted.store.openTurns(h.spec.id).map((open) => open.turnId)).toEqual(['turn-resume']);
    });

    it('续跑的轮：上次启动误报的那条被撤掉', async () => {
        const h = await makeChat();
        h.store.openTurn(h.spec.id, { botId: BOT_A.id, turn: 3, turnId: 'turn-resume', at: 1_700_000_000_000 });
        h.store.appendItem(h.spec.id, {
            id: 'n-stale',
            seq: 0,
            order: 1,
            turn: 3,
            turnId: 'turn-resume',
            at: 1,
            status: 'done',
            type: 'notice',
            data: { text: '上一段进程误报的', kind: 'interrupted', botId: BOT_A.id },
        });
        h.store.setDelivery({
            chatId: h.spec.id,
            messageId: 'msg-resume',
            botId: BOT_A.id,
            state: 'working',
            turn: 3,
            turnId: 'turn-resume',
        });

        expect(interruptedOf(await h.rebuild())).toHaveLength(0);
    });

    // 续跑开新轮（2026-12-12 用户裁 ##83）：旧轮先按中断收口，那条「没跑完」不再当误报撤掉 ——
    // 以前续跑沿用原 turnId，断点前后隔十几小时的条目并进同一条回复，位置取首条 item，
    // 而页脚时间读 turns.started_at（续跑收尾又覆盖成新时刻）—— 页面上就成了「晚的卡排在前面」。
    it('续跑开新轮：旧轮的事实保留，回答落在新 turnId 上', async () => {
        const h = await makeChat();
        h.store.appendItem(h.spec.id, {
            id: 'msg-resume',
            seq: 0,
            order: 1,
            turn: 3,
            turnId: 'turn-resume',
            at: 1,
            status: 'done',
            type: 'chat',
            author: HUMAN,
            data: { text: '原话' },
        });
        h.store.appendItem(h.spec.id, {
            id: 'n-stale',
            seq: 0,
            order: 2,
            turn: 3,
            turnId: 'turn-resume',
            at: 2,
            status: 'done',
            type: 'notice',
            data: { text: '上一段进程报的', kind: 'interrupted', botId: BOT_A.id },
        });
        h.store.setDelivery({
            chatId: h.spec.id,
            messageId: 'msg-resume',
            botId: BOT_A.id,
            state: 'working',
            turn: 3,
            turnId: 'turn-resume',
        });

        const restarted = await h.rebuild();
        void (await restarted.chat.recover());
        await waitFor(async () => (await restarted.chat.deliveries()).every((d) => d.state === 'delivered'));

        // 旧轮确实没跑完：那条事实留着（新语义下它不再被当成「误报」）
        expect(interruptedOf(restarted).map((it) => it.turnId)).toEqual(['turn-resume']);
        expect(restarted.store.openTurns(h.spec.id)).toEqual([]);
        // 回答落在新轮上，delivery 也跟着换成新轮
        const answered = restarted.items().filter((it) => it.type === 'chat' && it.author?.role === 'bot');
        expect(answered).toHaveLength(1);
        expect(answered[0]?.turnId).not.toBe('turn-resume');
        const stored = storedTurnIdOf(restarted.store, 'msg-resume');
        expect(stored).toBe(answered[0]?.turnId);
    });

    // 真实现场（##83）：10:12 开跑的一轮 10:19 卡死，进程 23:45 被杀、重启后 recover 重投。
    // 以前重投沿用旧 turnId → 23:47 之后的条目挂在 10:12 那一轮下面。
    it('续跑前把旧轮按中断收口：落事实、销标记，新轮不复用旧 turnId', async () => {
        const h = await makeChat();
        h.store.openTurn(h.spec.id, { botId: BOT_A.id, turn: 3, turnId: 'turn-old', at: 1_700_000_000_000 });
        h.store.setDelivery({
            chatId: h.spec.id,
            messageId: 'msg-old',
            botId: BOT_A.id,
            state: 'working',
            turn: 3,
            turnId: 'turn-old',
            text: '崩溃前已经开始跑的那句',
        });

        const restarted = await h.rebuild();
        await (await restarted.chat.recover());
        await waitFor(async () => (await restarted.chat.deliveries()).every((d) => d.state === 'delivered'));

        // 旧轮：一条中断事实 + 标记销掉
        expect(interruptedOf(restarted).map((it) => it.turnId)).toEqual(['turn-old']);
        expect(restarted.store.openTurns(h.spec.id)).toEqual([]);
        // 新轮：回答与投递都不再用 turn-old
        const answered = restarted.items().filter((it) => it.type === 'chat' && it.author?.role === 'bot');
        expect(answered).toHaveLength(1);
        expect(answered[0]?.turnId).not.toBe('turn-old');
        expect(storedTurnIdOf(restarted.store, 'msg-old')).toBe(answered[0]?.turnId);
    });

    // 启动时的自动恢复 + 人在界面上点「恢复房间」会同时进同一个房间（##83）。
    // 两份 recover 各给同一个旧轮收口 → 两条中断事实 + 两条队列项，先到的那条带着
    // **已被收口的旧轮**再跑一遍。这里锁“只跑一遍”。
    it('并发 recover：同一个房间只跑一遍，旧轮不重复收口', async () => {
        const h = await makeChat();
        h.store.openTurn(h.spec.id, { botId: BOT_A.id, turn: 3, turnId: 'turn-race', at: 1_700_000_000_000 });
        h.store.setDelivery({
            chatId: h.spec.id,
            messageId: 'msg-race',
            botId: BOT_A.id,
            state: 'working',
            turn: 3,
            turnId: 'turn-race',
            text: '并发恢复时只该被投一次',
        });

        const restarted = await h.rebuild();
        await Promise.all([(await restarted.chat.recover()), (await restarted.chat.recover())]);
        await waitFor(async () => (await restarted.chat.deliveries()).every((d) => d.state === 'delivered'));

        // 中断事实只有一条（收口一遍）
        expect(interruptedOf(restarted).map((it) => it.turnId)).toEqual(['turn-race']);
        // 回答也只有一条（没有第二条带着旧轮再跑）
        const answered = restarted.items().filter((it) => it.type === 'chat' && it.author?.role === 'bot');
        expect(answered).toHaveLength(1);
        expect(answered[0]?.turnId).not.toBe('turn-race');
    });

    it('真中断的轮不会因为别的轮收尾被误删', async () => {
        const h = await makeChat();
        h.store.appendItem(h.spec.id, {
            id: 'n-crashed',
            seq: 0,
            order: 1,
            turn: 3,
            turnId: 'turn-crashed',
            at: 1,
            status: 'done',
            type: 'notice',
            data: { text: '真的没跑完', kind: 'interrupted', botId: BOT_A.id },
        });

        // 下一轮正常跑完（不同 turnId）—— 上一轮的结局该留着
        await h.chat.say({ text: '再跑一轮', author: HUMAN });
        expect(interruptedOf(h)).toHaveLength(1);
    });

    it('一轮报错收尾后队列里还压着消息：接着跑要开新轮，重启恢复清单才看得到它', async () => {
        /*
         * 现场（2026-12-29 prod 两个 worker）：一轮因 LLM 报错 `turn.end` 收尾，队列里还压着
         * 排队时绑到这一轮的投递（bot / system 消息不走 steer）。下一批若沿用同一个 turnId：
         * `openTurn` 的 ON CONFLICT 不清 `ended_at` ⇒ 这一轮在 `agent_turns` 里仍是「已收尾」，
         * `openTurns` / `interruptedByChat` 都看不见它 ⇒ 重启后恢复清单漏列、recover 按
         * closedTurnId 把投递直接标 delivered 不续跑。
         */
        let releaseFirst!: () => void;
        const firstGate = new Promise<void>((resolve) => {
            releaseFirst = resolve;
        });
        let releaseSecond!: () => void;
        const secondGate = new Promise<void>((resolve) => {
            releaseSecond = resolve;
        });
        const turnIds: string[] = [];
        const h = await makeChat({
            run: (input) =>
                (async function* (): AsyncIterable<AgentEvent> {
                    const index = turnIds.length;
                    const turnId = input.turnId ?? 'turn';
                    turnIds.push(turnId);
                    yield { seq: 1, type: 'run.started', turnId, messageId: `msg-${index}` };
                    if (index === 0) {
                        await firstGate;
                        yield { seq: 2, type: 'run.failed', turnId, message: '网关 500' };
                        return;
                    }
                    await secondGate;
                    const text = '第二句的回复';
                    yield { seq: 2, type: 'text.delta', messageId: `msg-${index}`, delta: text };
                    yield {
                        seq: 3,
                        type: 'run.finished',
                        turnId,
                        finishReason: 'stop',
                        steps: 1,
                        maxOutputTokens: input.maxOutputTokens ?? 0,
                    };
                    yield { seq: 4, type: 'run.completed', turnId };
                })(),
        });

        const first = h.chat.say({ text: '第一句', author: HUMAN });
        await waitFor(() => turnIds.length === 1);
        // 运行中又来一条（system / bot 消息：不走 steer）—— 排队时就绑上了当前轮
        const second = h.chat.say({ text: '第二句', author: HUMAN, kind: 'system' });
        await waitFor(async () => (await h.chat.deliveries()).length === 2);
        releaseFirst();
        await waitFor(() => turnIds.length === 2);

        // 第二批开跑：它开的是新轮，不是复用那个已收尾的 turnId
        expect(turnIds[1]).not.toBe(turnIds[0]);
        // 未收尾标记在（重启后 openTurns / 恢复清单靠它）
        expect(h.store.openTurns(h.spec.id).map((open) => open.turnId)).toEqual([turnIds[1]]);
        // 投递行跟着换到新轮（recover 按 delivery.turnId 对账）
        const secondMessageId = h.items().find((item) => item.type === 'chat' && item.data.text === '第二句')?.id;
        expect(storedTurnIdOf(h.store, secondMessageId ?? '')).toBe(turnIds[1]);
        // 恢复清单判据（interruptedByChat）：working 投递 + 未收尾轮、且轮开始于本进程之前 → 算"上次断掉"
        expect(h.store.interruptedByChat(Date.now() + 60_000)[h.spec.id]).toBe(1);

        // 让第二批正常跑完：两轮各自一条结算（两个不同的 turnId），不会出现「同一 turnId 两个结算」
        releaseSecond();
        await Promise.all([first, second]);
        await waitFor(async () => (await h.chat.deliveries()).every((delivery) => delivery.state === 'delivered'));
        expect(h.store.turnSettlements(h.spec.id).map((row) => row.turnId).sort()).toEqual([...turnIds].sort());
        expect(h.store.openTurns(h.spec.id)).toEqual([]);
    });
});

// 事件信封（产生侧）：每条落库的条目都自己带 source / scope / target，
// 不再靠消费方看 type 去猜「谁能读得到」。
describe('事件信封（产生侧）', () => {
    it.skip('', async () => {
        const h = await makeChat();
        await h.chat.say({ text: '@notes 看下这个', author: HUMAN });

        const item = h.items().find((entry) => entry.type === 'chat');
        expect(item?.source).toEqual({ kind: 'human', id: HUMAN.id, label: HUMAN.name, via: 'ui' });
        expect(item?.scope).toBe('public');
        // 解析结果当场落库：@ 了谁就只写谁
        expect(item?.target).toMatchObject({ how: 'mention', recipients: [BOT_B.id] });
    });

    it('quiet 消息 ⇒ 同样全房可见，但 target.recipients 为空（谁也不叫醒）', async () => {
        const h = await makeChat();
        await h.chat.say({ text: '记一笔', author: HUMAN, quiet: true });

        const item = h.items().find((entry) => entry.type === 'chat');
        expect(item?.scope).toBe('public');
        expect(item?.target?.recipients).toEqual([]);
    });
});

// 作业收口：有归属 ⇒ 定向叫醒起它的那个 bot；无归属（已退房）⇒ 只回报 false，**不落房间事件**。
// 后半条是 2026-11-30 的裁定：房间时间线只收结论，作业结局在作业卡上看。
describe('作业收口（notifyJobDone）', () => {
    function doneEvent(): JobDoneEvent {
        return {
            taskUri: `${'task:data-1'}#${BOT_A.id}`,
            text: 'sha.sh check 结束（退出码 0）',
            notify: { kind: 'job-done', run: 'run-1', state: 'exited', exitCode: 0 },
            run: { id: 'run-1' },
        } as unknown as JobDoneEvent;
    }

    it('起它的成员已不在房间 ⇒ 返回 false，且不落任何房间条目', async () => {
        const h = await makeChat();
        const before = h.items().length;

        const ok = (await h.chat.notifyJobDone({ chatId: h.chat.id, botId: 'bot:gone' }, doneEvent()));

        expect(ok).toBe(false);
        expect(h.items()).toHaveLength(before);
        expect(h.items().some((item) => item.type === 'notice' && item.data.kind === 'job-done')).toBe(false);
    });

    it('有归属 ⇒ 落一条 job-done 并叫醒它', async () => {
        const h = await makeChat();

        const ok = (await h.chat.notifyJobDone({ chatId: h.chat.id, botId: BOT_A.id }, doneEvent()));

        expect(ok).toBe(true);
        await waitFor(async () => h.runs.length > 0);
        const notices = h.items().filter((item) => item.type === 'notice' && item.data.kind === 'job-done');
        expect(notices).toHaveLength(1);
        expect(h.runs).toEqual(['diy']);
    });
});

describe('每个成员各开各的轮（2026-12-05 工作流卡死的根因）', () => {
    // 病根：`say()` 里用的是**房间级**一个 turn，而 `busy()` 是「任一会话在跑」。
    // 于是工作流第一个阶段的 bot 在跑时，发给下一个阶段 bot 的指令挂到了前者的轮上，
    // 两个 session 共用同一个 turnId，后者的 pump 永远跑不起来。
    //
    // 实测（run fl-01a246bb）：dev 和 review 两条 delivery 的 turn_id 都是 turn-mxajl6x7，
    // 而它们的 turn.start 分别在 23:03:10 和 23:03:25 —— 两次 newTurn 不可能给同一个 id。
    // 后果：review 卡了 24 分钟，一次 LLM 请求都没发。
    it('**A 还在跑时**给 B 发消息：B 必须拿到自己的 turn，不能挂到 A 的轮上', async () => {
        // 这是真正能暴露 bug 的场景（2026-12-05 工作流卡死就是它）：
        // 先让 A 跑起来并**保持跑着**（假 run 每轮 sleep(5)，中间只等 2ms），
        // 这时房间是 busy 的 —— 旧代码 `busy()` 为真就复用 A 的 turn，于是 B 拿到 A 的 turnId。
        const h = await makeChat();
        const first = h.chat.say({ text: '给 A 的', author: HUMAN, recipients: [BOT_A.id] });
        await sleep(2);
        const second = h.chat.say({ text: '给 B 的', author: HUMAN, recipients: [BOT_B.id] });
        await Promise.all([first, second]);

        const chats = h.items().filter((item) => item.type === 'chat' && item.author?.role === 'human');
        expect(chats).toHaveLength(2);
        // **核心断言**：A 在跑不能影响 B 的轮 —— 两条 turnId 必须不同
        expect(chats[0]?.turnId).not.toBe(chats[1]?.turnId);
    });

    it.skip('', async () => {
        // 注意：不带 recipients 时 `route()` 只选 owner（第一个成员），所以这里必须显式点名
        const h = await makeChat();
        await h.chat.say({ text: '一起看', author: HUMAN, recipients: [BOT_A.id, BOT_B.id] });
        expect(new Set(h.runs)).toEqual(new Set(['diy', 'notes']));
    });
});

describe('生命周期状态在 bot 上（u239 / u57：room_status 退役）', () => {
    /*
     * 2026-12-03 的教训：用户按了暂停，机器一重启就自己跑起来 —— 「暂停」必须落库，
     * 由 `recover()` 按它甄别。状态从 `room_status` 搬到 `bots.state`（领域就是 bot）。
     */
    it('paused：重启不续跑，排队中的投递被收口成 cancelled，且一句话都不说', async () => {
        const store = openTestStore(':memory:');
        seedBot(store, {
            id: BOT_A.id,
            type: 'project',
            domainId: 'chat:1',
            color: BOT_A.color,
            instructions: BOT_A.persona,
            modelKey: BOT_A.modelKey,
            reasoningEffort: null,
        });
        const item = { id: 'msg-paused', seq: 1, turnId: 't1', type: 'chat', at: 1, status: 'done', author: { id: 'human:我', name: '我', color: '#000', role: 'human' }, data: { text: '跑一下' } };
        store.appendItem('chat:1', item as never);
        store.setDelivery({ chatId: 'chat:1', messageId: 'msg-paused', botId: BOT_A.id, state: 'pending', mode: 'human', turn: 1, turnId: 't1' });

        const h = await makeChat({ store });
        h.chat.pause();
        expect(store.chatStatusOf('chat:1')).toBe('paused');
        await (await h.chat.recover());

        expect(h.runs).toEqual([]);
        expect((await h.chat.deliveries())[0]?.state).toBe('cancelled');
    });

    it('resume 之后照常续跑（状态回 active）', async () => {
        const store = openTestStore(':memory:');
        seedBot(store, { id: BOT_A.id, type: 'project', domainId: 'chat:1', color: BOT_A.color, instructions: BOT_A.persona, modelKey: BOT_A.modelKey, reasoningEffort: null });
        const item = { id: 'msg-resume', seq: 1, turnId: 't1', type: 'chat', at: 1, status: 'done', author: { id: 'human:我', name: '我', color: '#000', role: 'human' }, data: { text: '跑一下' } };
        store.appendItem('chat:1', item as never);
        store.setDelivery({ chatId: 'chat:1', messageId: 'msg-resume', botId: BOT_A.id, state: 'pending', mode: 'human', turn: 1, turnId: 't1' });

        const h = await makeChat({ store });
        h.chat.pause();
        h.chat.resume();
        expect(store.chatStatusOf('chat:1')).toBe('active');
        void (await h.chat.recover());
        await waitFor(async () => (await h.chat.deliveries())[0]?.state === 'delivered');
        expect(h.runs).toEqual(['diy']);
    });

    it('停的是**这个 bot**（不是房间）：它的投递在重启时被收口', async () => {
        /*
         * 工作流房的 bot 是 `<runId>:<stage>`，它的暂停/停止记在自己身上 ——
         * 房间 id 与 bot id 不是一个东西，所以 recover 要逐条看「投给谁、它停没停」。
         * 这里用 BOT_B（id 与房间不同）验证：房间 active，只停它。
         */
        const store = openTestStore(':memory:');
        seedBot(store, { id: BOT_B.id, type: 'project', color: '#222', instructions: '另一个', modelKey: '', reasoningEffort: null });
        const item = { id: 'msg-botstate', seq: 1, turnId: 't1', type: 'chat', at: 1, status: 'done', author: { id: 'human:我', name: '我', color: '#000', role: 'human' }, data: { text: '跑一下' } };
        store.appendItem('chat:1', item as never);
        store.setDelivery({ chatId: 'chat:1', messageId: 'msg-botstate', botId: BOT_B.id, state: 'pending', mode: 'human', turn: 1, turnId: 't1' });

        const h = await makeChat({ store, members: [{ botId: BOT_B.id }] });
        store.setChatStatus(BOT_B.id, 'paused'); // 房间仍 active，只有这个 bot 被停
        expect(store.chatStatusOf('chat:1')).toBe('active');

        await (await h.chat.recover());
        expect(h.runs).toEqual([]);
        expect((await h.chat.deliveries())[0]?.state).toBe('cancelled');
    });

    it('halt：记成 stopped（重启同样不续跑）', async () => {
        const store = openTestStore(':memory:');
        seedBot(store, { id: BOT_A.id, type: 'project', domainId: 'chat:1', color: BOT_A.color, instructions: BOT_A.persona, modelKey: BOT_A.modelKey, reasoningEffort: null });
        const h = await makeChat({ store });
        h.chat.halt();
        expect(store.chatStatusOf('chat:1')).toBe('stopped');
    });

    it('没有 bot 行 ⇒ active（没起过的东西谈不上停）', async () => {
        const store = openTestStore(':memory:');
        expect(store.chatStatusOf('chat:nowhere')).toBe('active');
    });
});
