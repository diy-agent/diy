import { describe, expect, it } from 'vitest';

import { compactBudgetOf } from '@diy-agent/compaction';

import {
    createSummaryCompactor,
    deriveCompactPosition,
    estimateTokens,
    retainTokensForTurns,
    simpleCompactor,
    type TranscriptEntry,
} from '../src/compaction';

const entry = (turn: number, text: string): TranscriptEntry => ({
    message: { role: 'user', content: text },
    origin: 'public',
    turn,
});

describe('retainTokensForTurns（手工压缩的保留量）', () => {
    it('从尾往前数轮累加 token；没有轮号的条目各自算一轮', () => {
        const entries = [entry(1, 'x'.repeat(400)), entry(1, 'x'.repeat(400)), entry(2, 'x'.repeat(400))];
        // 保 1 轮 = 最后一条；保 2 轮再多 turn 2 那条
        expect(retainTokensForTurns(entries, 1)).toBeLessThan(retainTokensForTurns(entries, 2));
        // 要得比现有轮数多 = 全部（不会凭空加量）
        expect(retainTokensForTurns(entries, 9)).toBe(retainTokensForTurns(entries, 2));
        // 0 = 压到头：保留量给最小（不是 0，判据要求 > 0 才有意义）
        expect(retainTokensForTurns(entries, 0)).toBe(1);

        // 无轮号 ⇒ 各自算一轮，否则「保 2 轮」会变成「保住整段种子」
        const untagged: TranscriptEntry[] = [
            { message: { role: 'user', content: 'x'.repeat(400) }, origin: 'public' },
            { message: { role: 'user', content: 'y'.repeat(400) }, origin: 'public' },
        ];
        expect(retainTokensForTurns(untagged, 1)).toBeLessThan(retainTokensForTurns(untagged, 2));
    });
});

describe('deriveCompactPosition（压缩账里的位置）', () => {
    const withSeq = (seq: number, turn: number): TranscriptEntry => ({
        message: { role: 'user', content: 'x' },
        origin: 'public',
        seq,
        turn,
    });

    it('保留段第一条带 seq 的条目 = 保留侧起点；被丢段给轮范围', () => {
        const pos = deriveCompactPosition({
            entries: [{ message: { role: 'user', content: 'note' }, origin: 'note' }, withSeq(41230, 311), withSeq(41231, 311)],
            removedEntries: [withSeq(1, 1), withSeq(2, 154), withSeq(3, 310)],
        });
        // note 没有 seq：跳过它，取第一条真条目
        expect(pos.retainedFromSeq).toBe(41230);
        expect(pos.turnFrom).toBe(1);
        expect(pos.turnTo).toBe(310);
    });

    it('条目都没有 seq / turn ⇒ 三个字段全缺省（不是 0）', () => {
        const bare = (): TranscriptEntry => ({ message: { role: 'user', content: 'x' }, origin: 'self' });
        const pos = deriveCompactPosition({ entries: [bare()], removedEntries: [bare()] });
        expect(pos.retainedFromSeq).toBeUndefined();
        expect(pos.turnFrom).toBeUndefined();
        expect(pos.turnTo).toBeUndefined();
        // 关键：不能写成 0（0 是合法 seq，读的人会当成真的）
        expect('retainedFromSeq' in pos).toBe(false);
    });

    it('部分缺失：有 seq 没 turn / 有 turn 没 seq 各自独立', () => {
        const pos = deriveCompactPosition({
            entries: [{ message: { role: 'user', content: 'x' }, origin: 'self', seq: 7 }],
            removedEntries: [{ message: { role: 'user', content: 'y' }, origin: 'self', turn: 4 }],
        });
        expect(pos.retainedFromSeq).toBe(7);
        expect(pos.turnFrom).toBe(4);
        expect(pos.turnTo).toBe(4);
    });

    it('没有 removedEntries（自定义策略不给）⇒ 只有 seq', () => {
        const pos = deriveCompactPosition({ entries: [withSeq(10, 2)] });
        expect(pos).toEqual({ retainedFromSeq: 10 });
    });
});

describe('simple compactor（判据来自 @diy-agent/compaction）', () => {
    const turnOf = (turn: number, chars: number): TranscriptEntry => entry(turn, 'x'.repeat(chars));

    it('窗口未知 ⇒ 自动不压（不猜数）', () => {
        const entries = [turnOf(1, 800), turnOf(2, 800)];
        expect(simpleCompactor.compact({ entries, budget: { keepTurns: 1 }, turn: 3, turnId: 't3' })).toBeNull();
    });

    it('没到触发线 ⇒ 不压（不是「每轮都压一次」）', () => {
        const entries = [turnOf(1, 800), turnOf(2, 800)];
        expect(
            simpleCompactor.compact({
                entries,
                budget: { keepTurns: 1 },
                windowTokens: 1_000_000,
                turn: 3,
                turnId: 't3',
            }),
        ).toBeNull();
    });

    it('到触发线 ⇒ 从最老的整轮丢，切点落在轮首', () => {
        // W=20000 ⇒ 触发线 4000 tok、保留 3200 tok；每轮 ≈ 200 tok，21 轮 ≈ 4200 tok
        const entries = Array.from({ length: 21 }, (_, i) => turnOf(i + 1, 800));
        const result = simpleCompactor.compact({
            entries,
            budget: { keepTurns: 1 },
            windowTokens: 20_000,
            turn: 22,
            turnId: 't22',
        });
        expect(result).not.toBeNull();
        expect(result!.dropped).toBeGreaterThan(0);
        // 整段丢：前后条数对得上，且保留区从某一轮的轮首开始（本例每轮一条）
        expect(result!.entries.length + result!.dropped).toBe(entries.length);
        expect(result!.entries[0]!.turn).toBe(result!.dropped + 1);
    });

    it('压完仍超触发线 ⇒ 不压（空转判据：不做净收益为负的压缩，也不白烧一次摘要）', () => {
        // 最后一轮自己就超触发行：怎么切都还是超 ⇒ 宁可不压
        const entries = [...Array.from({ length: 5 }, (_, i) => turnOf(i + 1, 800)), turnOf(6, 120_000)];
        expect(
            simpleCompactor.compact({
                entries,
                budget: { keepTurns: 1 },
                windowTokens: 20_000,
                turn: 7,
                turnId: 't7',
            }),
        ).toBeNull();
    });

    it('手动 force：窗口未知也压，保留量按 keepTurns（0 = 压到头）', () => {
        const entries = [turnOf(1, 800), turnOf(2, 800), turnOf(3, 800)];
        const result = simpleCompactor.compact({
            entries,
            budget: { keepTurns: 1 },
            turn: 4,
            turnId: 't4',
            force: true,
        });
        expect(result?.entries).toHaveLength(1);
        expect(result?.entries[0]?.turn).toBe(3);
        expect(result?.dropped).toBe(2);
    });
});

describe('summary compactor：校验与错误分段（函数式调用那一层）', () => {
    const entriesOf = (chars: number): TranscriptEntry[] => [
        entry(1, 'x'.repeat(chars)),
        entry(2, 'y'.repeat(chars)),
        entry(3, '最新消息'),
    ];
    const compactorWith = (generate: () => Promise<string>) =>
        createSummaryCompactor({ modelKey: () => 'unused', sessionId: 'bot:test', generateSummary: generate });
    const run = (compactor: ReturnType<typeof compactorWith>, entries: TranscriptEntry[]) =>
        compactor.compact({ entries, budget: { keepTurns: 1 }, turn: 4, turnId: 'turn-4', force: true });

    it('摘要为空 → summaryError 落在「校验段」（errorStage=validate）', async () => {
        const result = await run(
            compactorWith(async () => JSON.stringify({ conclusions: [], changes: [], todos: [], open: [] })),
            entriesOf(40),
        );
        expect(result?.summarized).toBe(false);
        expect(result?.summaryError).toContain('摘要为空');
        expect(result?.errorStage).toBe('validate');
    });

    it('摘要没有缩小源 → 判为校验失败（长历史才判）', async () => {
        // 源 4000+ 字；让摘要渲染出来比源还长
        const result = await run(
            compactorWith(async () =>
                JSON.stringify({ conclusions: [`要点 ${'很长的内容'.repeat(900)}`], changes: [], todos: [], open: [] }),
            ),
            entriesOf(2100),
        );
        expect(result?.summarized).toBe(false);
        expect(result?.errorStage).toBe('validate');
        expect(result?.summaryError).toContain('没有缩小源');
    });

    it('调用抛错 → errorStage=call，且会重试一次', async () => {
        let calls = 0;
        const result = await run(
            compactorWith(async () => {
                calls += 1;
                throw new Error('模型 429');
            }),
            entriesOf(40),
        );
        expect(calls).toBe(2); // 有界重试：两次
        expect(result?.errorStage).toBe('call');
        expect(result?.summaryError).toContain('429');
    });

    it('第一次答歪、第二次成功 → 用第二次的结果（重试有意义）', async () => {
        let calls = 0;
        const result = await run(
            compactorWith(async () => {
                calls += 1;
                return calls === 1
                    ? JSON.stringify({ conclusions: [], changes: [], todos: [], open: [] }) // 空 → 校验拦下
                    : JSON.stringify({ conclusions: ['第二次的说法'], changes: [], todos: [], open: [] });
            }),
            entriesOf(40),
        );
        expect(calls).toBe(2);
        expect(result?.summarized).toBe(true);
        expect(result?.summary).toContain('第二次的说法');
        expect(result?.errorStage).toBeUndefined();
    });
});

describe('summary compactor', () => {
    it('summarizes the removed history and returns the retained entries with a structured summary', async () => {
        let prompt = '';
        const compactor = createSummaryCompactor({
            modelKey: () => 'unused-in-test',
            sessionId: 'bot:test',
            generateSummary: async (input) => {
                prompt = input;
                return JSON.stringify({ conclusions: ['保留结论'], changes: [], todos: [], open: [] });
            },
        });
        const entries = [entry(1, '旧消息甲'), entry(2, '旧消息乙'), entry(3, '最新消息')];

        const result = await compactor.compact({
            entries,
            budget: { keepTurns: 1 },
            turn: 4,
            turnId: 'turn-4',
            force: true,
        });

        expect(result?.entries).toEqual([entries[2]]);
        expect(result?.dropped).toBe(2);
        expect(result?.summary).toContain('保留结论');
        expect(result?.summarized).toBe(true);
        expect(prompt).toContain('旧消息甲');
        expect(prompt).toContain('旧消息乙');
        expect(prompt).not.toContain('最新消息');
    });

    it('被丢条目都不带 turn ⇒ 摘要 turns 仍然 ≥ 1（不是 <summary turns="0">）', async () => {
        // 实测来源：房间 task-mwlxxv3u 的摘要头是 turns="0" —— pending 推进来的条目
        // 没有 turn，Set 为空，于是「折了 300 多轮」写成 0
        const untagged: TranscriptEntry[] = [
            { message: { role: 'user', content: '旧消息甲' }, origin: 'public' },
            { message: { role: 'assistant', content: [{ type: 'text', text: '旧回复' }] }, origin: 'self' },
            { message: { role: 'user', content: '最新消息' }, origin: 'public' },
        ];
        const compactor = createSummaryCompactor({
            modelKey: () => 'unused-in-test',
            sessionId: 'bot:test',
            generateSummary: async () => JSON.stringify({ conclusions: ['C'], changes: [], todos: [], open: [] }),
        });
        const result = await compactor.compact({
            entries: untagged,
            budget: { keepTurns: 1 },
            turn: 3,
            turnId: 'turn-3',
            force: true,
        });
        expect(result?.summary).toContain('<summary turns="1">');
        expect(result?.summary).not.toContain('turns="0"');
    });

    it('keeps the old summary when summary generation fails', async () => {
        const oldNote: TranscriptEntry = {
            message: { role: 'user', content: '[更早的 1 条消息已折叠]\n\n旧摘要内容' },
            origin: 'note',
        };
        const compactor = createSummaryCompactor({
            modelKey: () => 'unused-in-test',
            sessionId: 'bot:test',
            generateSummary: async () => {
                throw new Error('summary unavailable');
            },
        });
        const entries = [oldNote, entry(1, '中间消息'.repeat(20)), entry(2, '最新消息')];

        const result = await compactor.compact({
            entries,
            budget: { keepTurns: 1 },
            turn: 3,
            turnId: 'turn-3',
            force: true,
        });

        expect(result?.summary).toContain('旧摘要内容');
        expect(result?.summarized).toBe(false);
    });
});

describe('compactBudgetOf：压缩预算要扣掉输出预留', () => {
    it('1,048,576 窗口、384k 输出预留 ⇒ 664,576（2026-12-03 实测那组数）', () => {
        expect(compactBudgetOf(1_048_576, 384_000)).toBe(664_576);
    });

    it('小窗口扣完连固定余量都放不下 ⇒ 退回整窗口（请求侧 max_tokens 收窄兜底）', () => {
        expect(compactBudgetOf(20_000, 16_384)).toBe(20_000);
    });

    it('窗口未知（0）⇒ 0，不猜', () => {
        expect(compactBudgetOf(0, 384_000)).toBe(0);
    });
});

// ── 图片字节必须进估算（2026-12-06 超窗 400 的第二半根因） ─────────────────
//
// transcript 里图早被 media-scrub 换成一行说明，字节只以 `bytes` 存在。不算它，
// 判据就会在「真请求 134 万 token」时报「才 27 万，没到线」（fl-01a24bb7 实测）。

describe('estimateTokens 把图片字节算进上下文', () => {
    const shot = (turn: number, bytes: number): TranscriptEntry => ({
        message: {
            role: 'tool',
            content: [
                {
                    type: 'tool-result',
                    toolCallId: `img-${String(turn)}`,
                    toolName: 'view_image',
                    // transcript 里的形状：字节已经被 scrub 掉，只剩说明 + ref
                    output: {
                        type: 'text',
                        value: '[a.png（image/png）已交给模型看过；落库不留字节]',
                        attachments: [{ id: 'x', kind: 'image', mime: 'image/png', bytes, displayName: 'a.png' }],
                    },
                },
            ],
        } as never,
        origin: 'self',
        turn,
    });

    it('一张 3 MB 的截图 ≈ 100 万 token（不是「一行说明」的几十个 token）', () => {
        const one = estimateTokens([shot(1, 3_000_000)]);
        // bytes/3 = 100 万；允许说明文字的零头
        expect(one).toBeGreaterThan(900_000);
        expect(one).toBeLessThan(1_100_000);
        // 不算字节的话只有这一行的几十个 token —— 正是原来那个 bug 的量级
        const bare: TranscriptEntry = { ...shot(1, 0) };
        expect(estimateTokens([bare])).toBeLessThan(100);
    });

    it('人贴的图（entry.attachments）也算', () => {
        const pasted: TranscriptEntry = {
            message: { role: 'user', content: '[附图]' },
            origin: 'public',
            turn: 1,
            attachments: [{ id: 'y', kind: 'image', mime: 'image/png', bytes: 2_000_000, displayName: 'b.png' }],
        };
        expect(estimateTokens([pasted])).toBeGreaterThan(600_000);
    });
});
