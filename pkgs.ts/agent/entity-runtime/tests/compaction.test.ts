import { describe, expect, it } from 'vitest';

import { compactBudgetOf } from '@diy-agent/compaction';

import {
    condenseEntriesForSummary,
    createSummaryCompactor,
    deriveCompactPosition,
    retainTokensForTurns,
    selfcheckInstruction,
    simpleCompactor,
    type TranscriptEntry,
} from '@diy-agent/agent';
import { testProviderStrategies } from './support/inject';

const entry = (turn: number, text: string): TranscriptEntry => ({
    message: { role: 'user', content: text },
    origin: 'public',
    turn,
});

describe('retainTokensForTurns（保留轮次的保留量；自动与手工共用）', () => {
    it('从尾往前数轮累加 token；没有轮号的条目各自算一轮', async () => {
        const entries = [entry(1, 'x'.repeat(400)), entry(1, 'x'.repeat(400)), entry(2, 'x'.repeat(400))];
        // 保 1 轮 = 最后一条；保 2 轮再多 turn 2 那条
        expect(retainTokensForTurns(entries, 1)).toBeLessThan(retainTokensForTurns(entries, 2));
        // 要得比现有轮数多 = 全部（不会凭空加量）
        expect(retainTokensForTurns(entries, 9)).toBe(retainTokensForTurns(entries, 2));
        // 0 = 真 0 轮（一条不留）：保留量给 0，由判据的 dropAll 分支整段丢
        // （以前给 1 token，切点会吸到最近的 user ⇒ 实际留最后 1 轮）
        expect(retainTokensForTurns(entries, 0)).toBe(0);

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

    it('保留段第一条带 seq 的条目 = 保留侧起点；被丢段给轮范围', async () => {
        const pos = deriveCompactPosition({
            entries: [{ message: { role: 'user', content: 'note' }, origin: 'note' }, withSeq(41230, 311), withSeq(41231, 311)],
            removedEntries: [withSeq(1, 1), withSeq(2, 154), withSeq(3, 310)],
        });
        // note 没有 seq：跳过它，取第一条真条目
        expect(pos.retainedFromSeq).toBe(41230);
        expect(pos.turnFrom).toBe(1);
        expect(pos.turnTo).toBe(310);
    });

    it('条目都没有 seq / turn ⇒ 三个字段全缺省（不是 0）', async () => {
        const bare = (): TranscriptEntry => ({ message: { role: 'user', content: 'x' }, origin: 'self' });
        const pos = deriveCompactPosition({ entries: [bare()], removedEntries: [bare()] });
        expect(pos.retainedFromSeq).toBeUndefined();
        expect(pos.turnFrom).toBeUndefined();
        expect(pos.turnTo).toBeUndefined();
        // 关键：不能写成 0（0 是合法 seq，读的人会当成真的）
        expect('retainedFromSeq' in pos).toBe(false);
    });

    it('部分缺失：有 seq 没 turn / 有 turn 没 seq 各自独立', async () => {
        const pos = deriveCompactPosition({
            entries: [{ message: { role: 'user', content: 'x' }, origin: 'self', seq: 7 }],
            removedEntries: [{ message: { role: 'user', content: 'y' }, origin: 'self', turn: 4 }],
        });
        expect(pos.retainedFromSeq).toBe(7);
        expect(pos.turnFrom).toBe(4);
        expect(pos.turnTo).toBe(4);
    });

    it('没有 removedEntries（自定义策略不给）⇒ 只有 seq', async () => {
        const pos = deriveCompactPosition({ entries: [withSeq(10, 2)] });
        expect(pos).toEqual({ retainedFromSeq: 10 });
    });
});

describe('simple compactor（判据来自 @diy-agent/compaction）', () => {
    const turnOf = (turn: number, chars: number): TranscriptEntry => entry(turn, 'x'.repeat(chars));

    it('窗口未知 ⇒ 自动不压（不猜数）', async () => {
        const entries = [turnOf(1, 800), turnOf(2, 800)];
        expect(simpleCompactor.compact({ entries, budget: { keepTurns: 1 }, turn: 3, turnId: 't3' })).toBeNull();
    });

    it('没到触发线 ⇒ 不压（不是「每轮都压一次」）', async () => {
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

    it('到触发线 ⇒ 从最老的整轮丢，切点落在轮首', async () => {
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

    it('最后一轮自己就超上限 ⇒ 照样丢老消息（能丢多少算多少，2026-12-12）', async () => {
        // 目标 = 压缩上限：压完仍超上限，但丢掉的老消息是净收益 —— 不再拿「空转」当理由什么都不做
        const entries = [...Array.from({ length: 5 }, (_, i) => turnOf(i + 1, 800)), turnOf(6, 120_000)];
        const result = simpleCompactor.compact({
            entries,
            budget: { keepTurns: 1 },
            windowTokens: 20_000,
            turn: 7,
            turnId: 't7',
        });
        expect(result).not.toBeNull();
        expect(result?.dropped).toBeGreaterThan(0);
    });

    it('覆盖触发线时**跳过**「压完仍超」：设 2000 而最近一轮很大，也要真压（用户 2026-12-10：「设了 2000 没触发」）', async () => {
        // 同一份数据在窗口口径下是「不压」（上一条）；配置里的小触发线是**测试旋钮**，
        // 最近一轮本身就 12 万字符 ⇒ 保留区永远 ≥ 2000，判据若不跳过就永远不会压。
        const entries = [...Array.from({ length: 5 }, (_, i) => turnOf(i + 1, 800)), turnOf(6, 120_000)];
        const result = simpleCompactor.compact({
            entries,
            budget: { keepTurns: 1 },
            windowTokens: 1_000_000,
            triggerTokens: 2_000,
            turn: 7,
            turnId: 't7',
        });
        expect(result).not.toBeNull();
        expect(result!.dropped).toBeGreaterThan(0);
        // 丢的是老消息：保留区从最后一轮的轮首开始
        expect(result!.entries[0]!.turn).toBe(6);
    });

    it('手动 force：窗口未知也压，保留量按 keepTurns（0 = 压到头）', async () => {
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
        createSummaryCompactor({
            providerStrategies: testProviderStrategies,
            modelKey: () => 'unused',
            sessionId: 'bot:test',
            generateSummary: generate,
        });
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
            providerStrategies: testProviderStrategies,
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
            providerStrategies: testProviderStrategies,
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

    it('当前聚焦（focus）：有就排在摘要最前面；没有就不出这一节', async () => {
        // 2026-12-09 用户：「看下是否需要增加其他字段，帮助 bot 了解任务WorkItem」——
        // 结论是加 focus（此刻做哪一条、为什么、停在哪），**不加WorkItem清单**（它每轮都单独注入）。
        const withFocus = createSummaryCompactor({
            providerStrategies: testProviderStrategies,
            modelKey: () => 'unused-in-test',
            sessionId: 'bot:test',
            generateSummary: async () =>
                JSON.stringify({ focus: '#26 验收按钮可点 —— 写库通了，界面刷新还没验', conclusions: ['C'], changes: [], todos: [], open: [] }),
        });
        const entries = [entry(1, '旧消息甲'), entry(2, '旧消息乙'), entry(3, '最新消息')];
        const done = await withFocus.compact({ entries, budget: { keepTurns: 1 }, turn: 4, turnId: 'turn-4', force: true });
        expect(done?.summary).toContain('当前聚焦：');
        expect(done?.summary).toContain('#26 验收按钮可点');
        // 排在「关键结论」之前：接手者第一眼要看的是「现在在做什么」
        expect(done?.summary!.indexOf('当前聚焦：')).toBeLessThan(done?.summary!.indexOf('关键结论：'));

        const without = createSummaryCompactor({
            providerStrategies: testProviderStrategies,
            modelKey: () => 'unused-in-test',
            sessionId: 'bot:test',
            generateSummary: async () => JSON.stringify({ conclusions: ['C'], changes: [], todos: [], open: [] }),
        });
        const bare = await without.compact({ entries, budget: { keepTurns: 1 }, turn: 4, turnId: 'turn-4', force: true });
        expect(bare?.summary).not.toContain('当前聚焦：');
    });

    it('keeps the old summary when summary generation fails', async () => {
        const oldNote: TranscriptEntry = {
            message: { role: 'user', content: '[更早的 1 条消息已折叠]\n\n旧摘要内容' },
            origin: 'note',
        };
        const compactor = createSummaryCompactor({
            providerStrategies: testProviderStrategies,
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

describe('保留轮次：自动与手工同一算法（2026-12-16）', () => {
    const turnOf = (turn: number, chars = 400): TranscriptEntry => entry(turn, 'x'.repeat(chars));

    it('keepTurns=0（缺省）= 真 0 轮：一条不留', async () => {
        const entries = [turnOf(1), turnOf(2), turnOf(3)];
        const result = simpleCompactor.compact({
            entries,
            budget: { keepTurns: 0 },
            windowTokens: 20_000,
            triggerTokens: 100,
            turn: 4,
            turnId: 't4',
        });
        expect(result?.dropped).toBe(3);
        expect(result?.entries).toHaveLength(0);
    });

    it('keepTurns=2：只保留最后 2 轮（前面都丢）', async () => {
        const entries = [turnOf(1), turnOf(2), turnOf(3), turnOf(4)];
        const result = simpleCompactor.compact({
            entries,
            budget: { keepTurns: 2 },
            windowTokens: 20_000,
            triggerTokens: 100,
            turn: 5,
            turnId: 't5',
        });
        expect(result?.entries.map((item) => item.turn)).toEqual([3, 4]);
    });

    it('自动（force=false）与手动（force=true）同一 keepTurns ⇒ 切点一致', async () => {
        const entries = [turnOf(1), turnOf(2), turnOf(3), turnOf(4)];
        const auto = simpleCompactor.compact({
            entries,
            budget: { keepTurns: 2 },
            windowTokens: 20_000,
            triggerTokens: 100,
            turn: 5,
            turnId: 't5',
        });
        const manual = simpleCompactor.compact({
            entries,
            budget: { keepTurns: 2 },
            turn: 5,
            turnId: 't5',
            force: true,
        });
        expect(auto).not.toBeNull();
        expect(manual).not.toBeNull();
        expect(auto?.dropped).toBe(manual?.dropped);
        expect(auto?.entries.map((item) => item.turn)).toEqual(manual?.entries.map((item) => item.turn));
    });

    it('历史 ≤ keepTurns 轮 ⇒ 没有可压的（不压）', async () => {
        const entries = [turnOf(1), turnOf(2)];
        expect(
            simpleCompactor.compact({ entries, budget: { keepTurns: 2 }, turn: 3, turnId: 't3', force: true }),
        ).toBeNull();
    });

    it('只有旧压缩说明（note）可丢 ⇒ 不压（不空转）', async () => {
        const note: TranscriptEntry = {
            message: { role: 'user', content: '[更早的 2 条消息已折叠]' },
            origin: 'note',
        };
        const entries = [note, turnOf(3), turnOf(4)];
        expect(
            simpleCompactor.compact({ entries, budget: { keepTurns: 2 }, turn: 5, turnId: 't5', force: true }),
        ).toBeNull();
    });
});

describe('condenseEntriesForSummary：摘要输入按类型裁剪', () => {
    it('工具结果只留一行、跳过 reasoning 与 tool-call 参数，用户的话原文保留', async () => {
        const entries: TranscriptEntry[] = [
            { message: { role: 'user', content: 'WorkItem：把压缩损耗降下来' }, origin: 'public', turn: 3 },
            {
                message: {
                    role: 'assistant',
                    content: [
                        { type: 'reasoning', text: '想一想'.repeat(200) },
                        { type: 'text', text: '我决定用方案 A（先裁剪摘要输入）' },
                    ],
                },
                origin: 'self',
                turn: 3,
            },
            {
                message: {
                    role: 'assistant',
                    content: [
                        { type: 'tool-call', toolCallId: 'c1', toolName: 'bash', input: { command: 'x'.repeat(2000) } },
                    ],
                },
                origin: 'self',
                turn: 3,
            },
            {
                message: {
                    role: 'tool',
                    content: [
                        {
                            type: 'tool-result',
                            toolCallId: 'c1',
                            toolName: 'bash',
                            output: { type: 'text', value: '第一行输出\n' + 'x'.repeat(50_000) },
                        },
                    ],
                },
                origin: 'self',
                turn: 3,
            },
            { message: { role: 'user', content: '旧摘要（note）' }, origin: 'note' },
        ];

        const text = condenseEntriesForSummary(entries);

        expect(text).toContain('WorkItem：把压缩损耗降下来');
        expect(text).toContain('我决定用方案 A（先裁剪摘要输入）');
        expect(text).toContain('[轮3 工具] [工具结果 bash] 第一行输出');
        expect(text).toContain('共 50006 字符');
        // reasoning / tool-call 参数（50k+ 工具输出）都不得进摘要输入
        expect(text).not.toContain('想一想');
        expect(text).not.toContain('x'.repeat(1000));
        expect(text.length).toBeLessThan(5_000);
        // 旧摘要由调用方单独作为 priorText 合并，这里不重复
        expect(text).not.toContain('旧摘要（note）');
    });
});

describe('compactBudgetOf：压缩预算要扣掉输出预留', () => {
    it('1,048,576 窗口、384k 输出预留 ⇒ 664,576（2026-12-03 实测那组数）', async () => {
        expect(compactBudgetOf(1_048_576, 384_000)).toBe(664_576);
    });

    it('小窗口扣完连固定余量都放不下 ⇒ 退回整窗口（请求侧 max_tokens 收窄兜底）', async () => {
        expect(compactBudgetOf(20_000, 16_384)).toBe(20_000);
    });

    it('窗口未知（0）⇒ 0，不猜', async () => {
        expect(compactBudgetOf(0, 384_000)).toBe(0);
    });
});

describe('selfcheckInstruction（压缩后自查：先拉回历史原文，别再重读账本）', () => {
    it('第一步硬性要求 history.timeline（两档预算一次拿回），至少拿到最后用户消息 + bot 结论', async () => {
        const text = selfcheckInstruction(2, 12, 'manual', 'chat-1');
        expect(text).toContain('压缩已完成');
        expect(text).toContain("api.history.timeline({ id: 'chat-1' })");
        expect(text).toContain('tier1');
        expect(text).toContain('tier2');
        expect(text).toContain('最后一条用户消息');
        expect(text).toContain('最后一条 bot 结论');
        // 更早的细节仍走 messages / search → get
        expect(text).toContain('api.history.get({ ref })');
        expect(text).toContain("api.history.messages({ id: 'chat-1', turnFrom, turnTo, include: ['tools','reasoning'] })");
        // 第一步必须写在八个维度之前（顺序变了就不叫「第一步」）
        expect(text.indexOf('第一步（必做')).toBeLessThan(text.indexOf('八个维度'));
    });

    it('房间 id 直接写进指令，并明说 run_code 里没有 vars 变量（u44）', async () => {
        const text = selfcheckInstruction(2, 12, 'manual', 'chat-1');
        expect(text).toContain("id: 'chat-1'");
        expect(text).toContain('没有 `vars` 变量');
        expect(text).not.toContain('见 `vars.chat`');
        // 没传 chatId（估算 / 测试）时用占位符，不写成可执行的 vars 表达式
        expect(selfcheckInstruction(2, 12)).toContain('<本房间 chatId>');
    });

    it('不再叫 bot 重读WorkItem / 批次（账本与日志已在上下文动态挂载）', async () => {
        const text = selfcheckInstruction(2, 12);
        expect(text).toContain('vars.batches');
        expect(text).toContain('vars.workItems');
        expect(text).toContain('vars.journal');
        expect(text).toContain('不要调 `workItems.list` / `batch.list`');
        expect(text).not.toContain('计划与任务树');
    });

    it('折叠少（dropped < 8）不强行要求拉 timeline，改按需 search / messages；范围写进指令', () => {
        const heavy = selfcheckInstruction(2, 12, 'auto', 'chat-1', { position: { turnFrom: 1, turnTo: 4 } });
        expect(heavy).toContain('第一步（必做');
        expect(heavy).toContain('api.history.timeline');
        expect(heavy).toContain('第 1–4 轮');
        const light = selfcheckInstruction(2, 3, 'auto', 'chat-1', { position: { turnFrom: 5, turnTo: 6 } });
        expect(light).toContain('折叠很少（3 条');
        expect(light).toContain('第 5–6 轮');
        expect(light).not.toContain('第一步（必做');
        expect(light).not.toContain('api.history.timeline');
        expect(light).toContain('api.history.messages');
        expect(light).toContain('按需');
        // 阈值边界：8 条算多（回到必须拉 timeline）
        expect(selfcheckInstruction(0, 8, 'auto', 'chat-1')).toContain('第一步（必做');
    });

    it('auto / manual 都带第一步；结尾措辞各自对应', async () => {
        const auto = selfcheckInstruction(2, 12, 'auto');
        const manual = selfcheckInstruction(2, 12, 'manual');
        expect(auto).toContain('第一步（必做');
        expect(manual).toContain('第一步（必做');
        expect(auto).toContain('不要就此收尾');
        expect(manual).toContain('查完、记一笔、回一句就收尾');
        // manual 要人把拉回来的内容写进正文；auto 不做状态汇报
        expect(manual).toContain('没写 = 没拉');
        expect(auto).toContain('不要写成状态汇报');
    });

    it('带系统预取快照（u33）：列出最后消息/结论，不再硬性要求先拉 timeline', () => {
        const digest = '- 最后一条用户消息：继续做 u33\n- 最后一条 bot 结论：已完成一半';
        const text = selfcheckInstruction(0, 12, 'auto', 'chat-1', { digest });
        expect(text).toContain('【系统预取的最近上下文】');
        expect(text).toContain('继续做 u33');
        expect(text).toContain('已完成一半');
        expect(text).toContain('最近上下文已由系统预取');
        expect(text).toContain('api.history.messages');
        expect(text).not.toContain('第一步（必做');
        // 空 digest 等于没有（回旧口径）
        expect(selfcheckInstruction(0, 12, 'auto', 'chat-1', { digest: '   ' })).toContain('第一步（必做');
    });
});
