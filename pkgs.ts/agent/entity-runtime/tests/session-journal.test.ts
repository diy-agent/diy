// session-journal.test.ts —— 增量日志的崩溃语义（dsh / diy1 同款判据）。
//
// 锁三件事：
//   1. 轮内 append 不用等轮末：checkpoint 之后追的条目，load 能原样拼回来；
//   2. 最后一轮没闭合 ⇒ 给「有 tool-call、没有 tool-result」的调用补 error-text，
//      且补完不影响已有的配对；
//   3. 写到一半的最后一行（撕裂尾）不拖垮整份日志。

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import type { TranscriptEntry } from '@diy-agent/agent';
import {
    createSessionJournal,
    parseJournal,
    removeSessionJournalsOfBot,
    renameSessionJournals,
    repairDanglingToolCalls,
    replayJournal,
    sessionJournalPath,
} from '@diy-agent/agent/session-journal';

const dirs: string[] = [];

async function tempFile(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'diy-journal-'));
    dirs.push(dir);
    return join(dir, 'bot.jsonl'); // 2026-11-30 起一个 bot 一个文件
}

afterEach(async () => {
    for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

const user = (text: string): TranscriptEntry => ({ message: { role: 'user', content: text }, origin: 'public' });

const toolCall = (id: string): TranscriptEntry => ({
    message: { role: 'assistant', content: [{ type: 'tool-call', toolCallId: id, toolName: 'bash', input: {} }] },
    origin: 'self',
});

const toolResult = (id: string): TranscriptEntry => ({
    message: {
        role: 'tool',
        content: [{ type: 'tool-result', toolCallId: id, toolName: 'bash', output: { type: 'text', value: 'ok' } }],
    },
    origin: 'self',
});

describe('replayJournal', () => {
    it('checkpoint 之后的 append 按顺序拼回；turn.start 标记未闭合轮', async () => {
        const state = replayJournal([
            {
                type: 'checkpoint',
                at: '2026-11-29T10:00:00.000+0800',
                turn: 3,
                collapsed: 0,
                logSeqs: {},
                entries: [user('旧')],
            },
            { type: 'turn.start', at: '2026-11-29T10:00:01.000+0800', turn: 4, turnId: 't4' },
            {
                type: 'append',
                at: '2026-11-29T10:00:02.000+0800',
                entries: [{ message: { role: 'user', content: '新' }, origin: 'public', seq: 12 }],
            },
        ]);
        expect(state.snapshot.entries.map((entry) => entry.message.role)).toEqual(['user', 'user']);
        // 水位抬到 transcript 里最大的公共序号：崩溃后回放不会把这句再塞一遍
        // 夹具里的条目没有 `chat`（老形态 / session 自己的产出）→ 水位落在空键下，
        // 读回时由 session 落到「当前房间」上（见 session.ts 构造函数的兼容分支）
        expect(state.snapshot.logSeqs['']).toBe(12);
        expect(state.openTurn).toEqual({ turn: 4, turnId: 't4' });
    });

    it('再次 checkpoint 清掉未闭合标记', async () => {
        const state = replayJournal([
            { type: 'turn.start', at: '2026-11-29T10:00:00.000+0800', turn: 4, turnId: 't4' },
            {
                type: 'checkpoint',
                at: '2026-11-29T10:00:03.000+0800',
                turn: 4,
                collapsed: 0,
                logSeqs: {},
                closedTurnId: 't4',
                entries: [user('完成')],
            },
        ]);
        expect(state.openTurn).toBeUndefined();
        expect(state.snapshot.closedTurnId).toBe('t4');
    });
});

describe('compaction 账（type: compact）', () => {
    it('落一行压缩账，且不参与快照还原', async () => {
        const file = await tempFile();
        const journal = createSessionJournal(file);
        journal.commit({ turn: 3, collapsed: 0, entries: [{ origin: 'public', message: { role: 'user', content: 'hi' } }], logSeqs: {} });
        journal.recordCompact({
            at: new Date().toISOString(),
            turn: 3,
            turnId: 'turn-3',
            strategy: 'summary-fold-drop',
            dropped: 12,
            before: { entries: 20, chars: 9000 },
            after: { entries: 8, chars: 3000 },
            durationMs: 1200,
            summarized: false,
            summaryError: '摘要为空',
            budget: { keepTurns: 2 },
        });
        // 快照不受影响（压缩账是旁证，不是状态）
        expect(journal.load()?.collapsed).toBe(0);
        // 但账在：能按行读出来
        const records = parseJournal(await readFile(file, 'utf8'));
        const compact = records.filter((r) => r.type === 'compact');
        expect(compact).toHaveLength(1);
        expect(compact[0]).toMatchObject({ dropped: 12, summarized: false, summaryError: '摘要为空' });
    });
});

describe('readOnly：迁移只读，不写回修好的快照', () => {
    it('悬空工具调用照常修好（返回修好的），但文件一个字节都不动', async () => {
        const file = await tempFile();
        const journal = createSessionJournal(file);
        journal.begin({ turn: 1, turnId: 't1' });
        journal.append([user('开始'), toolCall('a')]); // 只有调用、没有结果 ⇒ 悬空
        const before = await readFile(file, 'utf8');

        const ro = createSessionJournal(file, { readOnly: true }).load();
        expect(ro?.entries).toHaveLength(3); // 修好了：补了一条 error-text
        expect(await readFile(file, 'utf8')).toBe(before); // 但没写回

        // 非只读照旧写回（同一份逻辑，不是两条路径）
        const rw = createSessionJournal(file).load();
        expect(rw?.entries).toHaveLength(3);
        expect(await readFile(file, 'utf8')).not.toBe(before);
    });
});

describe('repairDanglingToolCalls', () => {
    it('只给没有结果的调用补 error-text，已有配对原样保留', async () => {
        const entries = [user('开始'), toolCall('a'), toolResult('a'), toolCall('b')];
        const repaired = repairDanglingToolCalls(entries);
        expect(repaired).toHaveLength(5);
        const tail = repaired[4]!;
        expect(tail.message.role).toBe('tool');
        const content = tail.message.content as Array<{ type: string; toolCallId: string; output: { type: string } }>;
        expect(content).toHaveLength(1);
        expect(content[0]!.toolCallId).toBe('b');
        expect(content[0]!.output.type).toBe('error-text');
        // 原来的 4 条顺序 / 内容不变
        expect(repaired.slice(0, 4)).toEqual(entries);
    });

    it('没有悬空调用 ⇒ 一个字节都不改', async () => {
        const entries = [user('开始'), toolCall('a'), toolResult('a')];
        expect(repairDanglingToolCalls(entries)).toEqual(entries);
    });

    /**
     * 2026-12-08 现场（房间 46 被永久卡死）：一条 tool-call 的结果不在它正下方，
     * 而是被后面几条消息隔开了。按「紧邻的 role==='tool'」判会把它当成悬空，
     * 补一条假的「结局未知」—— 真的结果就被盖掉了。
     */
    it('结果不在正下方（中间夹了 user）⇒ 认得出已配对，不补假的', async () => {
        const entries = [toolCall('a'), user('中途来了新消息'), toolResult('a')];
        expect(repairDanglingToolCalls(entries)).toEqual(entries);
    });

    it('一次补多条：同一个 assistant 里两个调用都缺结果', async () => {
        const entries: TranscriptEntry[] = [
            {
                message: {
                    role: 'assistant',
                    content: [
                        { type: 'tool-call', toolCallId: 'x', toolName: 'bash', input: {} },
                        { type: 'tool-call', toolCallId: 'y', toolName: 'bash', input: {} },
                    ],
                },
                origin: 'self',
            },
        ];
        const repaired = repairDanglingToolCalls(entries);
        expect(repaired).toHaveLength(2);
        const content = repaired[1]!.message.content as Array<{ toolCallId: string }>;
        expect(content.map((part) => part.toolCallId)).toEqual(['x', 'y']);
    });

    it('幂等：对已经修过的结果再跑一次，一个字节都不改', async () => {
        const once = repairDanglingToolCalls([toolCall('a')]);
        expect(repairDanglingToolCalls(once)).toEqual(once);
    });
});

describe('createSessionJournal（真文件）', () => {
    it('轮内 append 后 load 能读回（不需要轮末 commit）', async () => {
        const file = await tempFile();
        const journal = createSessionJournal(file);
        journal.begin({ turn: 7, turnId: 't7' });
        journal.append([user('问题')]);
        journal.append([toolCall('call-1'), toolResult('call-1')]);
        const loaded = journal.load();
        expect(loaded?.entries).toHaveLength(3);
        expect(loaded?.entries[1]!.message.role).toBe('assistant');
        expect(loaded?.entries[2]!.message.role).toBe('tool');
    });

    /**
     * 2026-12-08 实证：悬空调用落进**已闭合**的轮里（`closedTurnId` 已写），
     * 原来的 `load()` 直接 `return snapshot`，一次都不修 —— 之后每一轮发请求都抛
     * `AI_MissingToolResultsError`，房间被永久卡死。
     */
    it('已闭合的轮里也有悬空 tool-call ⇒ load 照样修（不是只看最后一轮）', async () => {
        const file = await tempFile();
        const journal = createSessionJournal(file);
        journal.commit({
            turn: 457,
            collapsed: 0,
            entries: [user('开始'), toolCall('orphan'), user('下一轮')],
            logSeqs: {},
            closedTurnId: 't458',
        });
        const loaded = journal.load();
        expect(loaded?.entries).toHaveLength(4);
        const tool = loaded!.entries[2]!;
        expect(tool.message.role).toBe('tool');
        const content = tool.message.content as Array<{ toolCallId: string; output: { type: string } }>;
        expect(content[0]!.toolCallId).toBe('orphan');
        expect(content[0]!.output.type).toBe('error-text');
        // 落盘了：再读一次不会重复补
        expect(journal.load()?.entries).toHaveLength(4);
    });

    /**
     * **进程内缓存不能短路掉悬空修复**（2026-12-08，本轮事故的回归网）。
     *
     * 背景：启动提速给 `load()` 加了进程内缓存（同一 bot 在 7 个房间只重放一次）。
     * 而另一条线（f9b92354）在 `load()` 里加「不论轮是否闭合都补悬空 tool-call」。
     * 两者合在一起时，第一版是**先看缓存、命中就直接返回** —— 于是修好的那份从未被算出来，
     * 悬空调用留在内存里，之后每一轮发请求都抛 `AI_MissingToolResultsError`。
     *
     * 真正致命的是这个组合的**形态**：缓存命中在第二次 load 才发生，所以单看「第一次 load
     * 修没修」的测试是绿的，而线上每轮都挂。这条测试专门按「同一句柄 load 两次」写，
     * 第二次就是线上那个命中缓存的路径。
     */
    it('缓存命中时也要是修好的那份（不能把悬空调用带回来）', async () => {
        const file = await tempFile();
        const journal = createSessionJournal(file);
        // 已闭合的轮 + 悬空调用：正是线上那种「不在 openTurn 里」的形状
        journal.commit({
            turn: 457,
            collapsed: 0,
            entries: [user('开始'), toolCall('orphan-cached'), user('下一轮')],
            logSeqs: {},
            closedTurnId: 't458',
        });

        const first = journal.load();
        // 第一次：补上了
        expect(first?.entries).toHaveLength(4);
        // 第二次走缓存路径：**仍然**是补好的那份，且不会少、不会多
        const second = journal.load();
        expect(second?.entries).toHaveLength(4);
        expect(second?.entries[2]!.message.role).toBe('tool');
        const content = second!.entries[2]!.message.content as Array<{ toolCallId: string; output: { type: string } }>;
        expect(content[0]!.toolCallId).toBe('orphan-cached');
        expect(content[0]!.output.type).toBe('error-text');

        // 缓存的是修好的那份：拿它当 transcript 发请求时**没有悬空调用**
        // （判据与 AI SDK 的 convertToLanguageModelPrompt 一致：user/system 出现时不该有未配对的 call）
        const open = new Set<string>();
        for (const entry of second!.entries) {
            const message = entry.message;
            const parts = Array.isArray(message.content) ? message.content : [];
            if (message.role === 'assistant') {
                for (const part of parts) {
                    if ((part as { type?: string }).type === 'tool-call') {
                        open.add((part as { toolCallId: string }).toolCallId);
                    }
                }
            } else if (message.role === 'tool') {
                for (const part of parts) {
                    if ((part as { type?: string }).type === 'tool-result') {
                        open.delete((part as { toolCallId: string }).toolCallId);
                    }
                }
            } else if (message.role === 'user' || message.role === 'system') {
                expect(open.size).toBe(0);
            }
        }
        expect(open.size).toBe(0);
    });

    it('写盘之后缓存立刻失效（不会把旧快照当成当前会话）', async () => {
        const file = await tempFile();
        const journal = createSessionJournal(file);
        journal.commit({ turn: 1, collapsed: 0, entries: [user('第一版')], logSeqs: {} });
        expect(journal.load()?.entries).toHaveLength(1);

        // 再写一轮：缓存必须作废，否则读回来是「第一版」
        journal.commit({ turn: 2, collapsed: 0, entries: [user('第一版'), user('第二版')], logSeqs: {} });
        expect(journal.load()?.entries).toHaveLength(2);
    });

    it('未闭合轮 + 悬空 tool-call ⇒ load 自动补 error-text 并原子重写', async () => {
        const file = await tempFile();
        const journal = createSessionJournal(file);
        journal.begin({ turn: 7, turnId: 't7' });
        journal.append([user('起 lab'), toolCall('call-1')]);
        const loaded = journal.load();
        expect(loaded?.entries).toHaveLength(3);
        const content = loaded!.entries[2]!.message.content as Array<{ type: string; output: { type: string } }>;
        expect(content[0]!.output.type).toBe('error-text');
        // 修复结果已经落盘：再读一次不会重复补
        expect(journal.load()?.entries).toHaveLength(3);
    });

    it('轮末 commit 不会抹掉已写的压缩账（真实顺序：先 recordCompact 再 commit）', async () => {
        const file = await tempFile();
        const journal = createSessionJournal(file);
        journal.commit({ turn: 1, collapsed: 0, entries: [user('甲')], logSeqs: {} });
        journal.recordCompact({
            at: new Date().toISOString(),
            turn: 1,
            turnId: 'turn-1',
            strategy: 'summary-fold-drop',
            dropped: 5,
            before: { entries: 6, chars: 600 },
            after: { entries: 1, chars: 100 },
            durationMs: 100,
            summarized: true,
            summaryChars: 42,
            retainedFromSeq: 9,
            turnFrom: 1,
            turnTo: 4,
        });
        // 轮末：commit 会「原子重写整份日志」，不保留就再也查不到那条账
        journal.commit({ turn: 2, collapsed: 5, entries: [user('乙')], logSeqs: {} });
        const records = parseJournal(await readFile(file, 'utf8'));
        const compact = records.filter((record) => record.type === 'compact');
        expect(compact).toHaveLength(1);
        expect(compact[0]).toMatchObject({ dropped: 5, retainedFromSeq: 9, turnFrom: 1, turnTo: 4 });
        // 状态照常推进
        expect(journal.load()?.collapsed).toBe(5);
    });

    it('过程事件（step）只留档：落盘可读、不被当成损坏、不改变快照', async () => {
        const file = await tempFile();
        const journal = createSessionJournal(file);
        journal.begin({ turn: 7, turnId: 't7' });
        journal.append([user('问题')]);
        journal.step({ turn: 7, turnId: 't7', step: 'stall-retry', text: '已重新发起（第 1/3 次）' });
        const raw = await readFile(file, 'utf8');
        expect(raw).toContain('"type":"step"');
        expect(raw).toContain('stall-retry');
        // 解析器认这个类型（否则 verify 会把整份日志当损坏）
        expect(parseJournal(raw).some((record) => record.type === 'step')).toBe(true);
        // 过程记录不进快照：回放后条目还是那一条
        expect(journal.load()?.entries).toHaveLength(1);
    });

    it('轮末 commit 不抹掉过程事件（step）：重写日志时随 sidecar 一起保留', async () => {
        const file = await tempFile();
        const journal = createSessionJournal(file);
        journal.begin({ turn: 3, turnId: 't3' });
        journal.step({ turn: 3, turnId: 't3', step: 'retry', text: '请求没能送达：已重新发起（第 1/2 次）' });

        // 轮末：commit 会「原子重写整份日志，只留一条 checkpoint」—— step 必须活过这一下，
        // 否则「过程只留档」实际只活到这一轮结束。
        journal.commit({ turn: 3, collapsed: 0, logSeqs: { '': 5 }, entries: [user('问题')] });

        const records = parseJournal(await readFile(file, 'utf8'));
        expect(records.filter((record) => record.type === 'step')).toHaveLength(1);
        expect(records.filter((record) => record.type === 'checkpoint')).toHaveLength(1);
        // 状态照常推进
        expect(journal.load()?.entries).toHaveLength(1);
    });

    it('轮末 commit 只 append 一条 checkpoint（小文件不整份重写）', async () => {
        const file = await tempFile();
        const journal = createSessionJournal(file);
        journal.begin({ turn: 7, turnId: 't7' });
        journal.append([user('问题')]);
        journal.commit({ turn: 7, collapsed: 0, logSeqs: { '': 21 }, entries: [user('问题'), user('回答')] });
        const raw = await readFile(file, 'utf8');
        // 2026-12-11：小文件不再「读全文件 + 整份写」，只把快照 append 到末尾。
        // 于是 turn.start / append 都还在，checkpoint 在最后一条 —— 重放取最后那条（见 replayJournal）。
        const records = parseJournal(raw);
        expect(records.filter((record) => record.type === 'checkpoint')).toHaveLength(1);
        expect(records.at(-1)?.type).toBe('checkpoint');
        expect(records.some((record) => record.type === 'turn.start')).toBe(true);
        const loaded = journal.load();
        expect(loaded?.entries).toHaveLength(2);
        expect(loaded?.logSeqs['']).toBe(21);
    });

    it('工具执行前落盘的调用（tool.start）在崩溃后不丢：补 assistant + error-text 结果', async () => {
        const file = await tempFile();
        const journal = createSessionJournal(file);
        journal.begin({ turn: 7, turnId: 't7' });
        journal.append([user('起 lab')]);
        // 工具还没返回就崩了：条目里没有这次调用，只有 pre-execution 记录
        journal.toolStart({ turn: 7, toolCallId: 'call-lab', toolName: 'bash', input: { command: 'lab' } });
        const loaded = journal.load();
        const entries = loaded!.entries;
        expect(entries).toHaveLength(3);
        expect(entries[1]!.message.role).toBe('assistant');
        expect(entries[2]!.message.role).toBe('tool');
        const call = (entries[1]!.message.content as Array<{ toolCallId: string }>)[0]!;
        expect(call.toolCallId).toBe('call-lab');
        const result = (entries[2]!.message.content as Array<{ output: { type: string } }>)[0]!;
        expect(result.output.type).toBe('error-text');
    });

    it('工具正常收尾后，tool.start 不再重复补（assistant 已有这条调用）', async () => {
        const file = await tempFile();
        const journal = createSessionJournal(file);
        journal.begin({ turn: 7, turnId: 't7' });
        journal.append([user('起 lab'), toolCall('call-lab'), toolResult('call-lab')]);
        journal.toolStart({ turn: 7, toolCallId: 'call-lab', toolName: 'bash', input: {} });
        // 顺序反了也没关系：条目里已经有这次调用 ⇒ pre-execution 那笔作废
        const loaded = journal.load();
        expect(loaded?.entries).toHaveLength(3);
    });

    it('最后一行的撕裂尾被丢弃，前面的完整行仍然能读', async () => {
        const file = await tempFile();
        const journal = createSessionJournal(file);
        journal.begin({ turn: 7, turnId: 't7' });
        journal.append([user('完整')]);
        await writeFile(file, `${await readFile(file, 'utf8')}{"type":"append","at":"broken`, 'utf8');
        const loaded = journal.load();
        expect(loaded?.entries).toHaveLength(1);
        expect(parseJournal(await readFile(file, 'utf8')).length).toBe(2);
    });
});

describe('会话文件维护（角色合并 / 删角色 / 删房间）', () => {
    async function root(): Promise<string> {
        const dir = await mkdtemp(join(tmpdir(), 'diy-journal-files-'));
        dirs.push(dir);
        await mkdir(join(dir, 'sessions'), { recursive: true });
        return dir;
    }

    it('角色合并：一个 bot 一个文件，撞键时保留 turn 大的', async () => {
        const dir = await root();
        createSessionJournal(sessionJournalPath(dir, 'chat:1')).commit({
            turn: 9,
            collapsed: 0,
            logSeqs: {},
            entries: [user('a 新')],
        });
        createSessionJournal(sessionJournalPath(dir, 'bot:b')).commit({
            turn: 3,
            collapsed: 0,
            logSeqs: {},
            entries: [user('b 旧')],
        });

        // 2026-11-30：会话按 bot 一个文件，「合并」就是把 a 的文件改名成 b（撞键留 turn 大的）
        const result = renameSessionJournals(dir, 'chat:1', 'bot:b');
        // 撞键的处理是「删掉目标、把大的那份改过去」⇒ renamed 1 / dropped 0
        expect(result).toMatchObject({ renamed: 1, dropped: 0 });
        expect(createSessionJournal(sessionJournalPath(dir, 'bot:b')).load()?.entries[0]?.message.content).toBe('a 新');
    });

    it('删角色：按 bot 清（一个 bot 一个文件）', async () => {
        const dir = await root();
        for (const [bot, text] of [
            ['chat:1', 'a1'],
            ['bot:b', 'b1'],
        ] as const) {
            createSessionJournal(sessionJournalPath(dir, bot)).commit({
                turn: 1,
                collapsed: 0,
                logSeqs: {},
                entries: [user(text)],
            });
        }
        expect(removeSessionJournalsOfBot(dir, 'chat:1')).toBe(1);
        expect(createSessionJournal(sessionJournalPath(dir, 'chat:1')).load()).toBeUndefined();
        // 别人的会话不受影响
        expect(createSessionJournal(sessionJournalPath(dir, 'bot:b')).load()?.entries[0]?.message.content).toBe('b1');
    });
});
