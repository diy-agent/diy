// journal-repair-open-turn.test.ts —— 修复悬空工具调用**不能**顺手抹掉「这一轮还没收尾」（2026-12-11，u5）。
//
// 既有缺陷：`load()` 修悬空工具调用后把整份文件重写成「sidecar + checkpoint」，而
// `replayJournal` 遇 checkpoint 会把 `openTurn` / `openTurnUsage` 清零 ——
// 于是修过一次的文件下次 load 时：未闭合轮没了，崩溃轮已花掉的量也没了，
// 结算行把那一轮算成免费。
//
// 修法：写回时把「未闭合轮的 turn.start + 它名下的 usage」排在新 checkpoint **之后**，
// 让重放重新建立起 openTurn / openTurnUsage。checkpoint 的语义不变。

import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { createSessionJournal, parseJournal } from '@diy-agent/agent/session-journal';

let dir: string | undefined;
afterEach(() => {
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
});

function tempFile(): string {
    dir = mkdtempSync(join(tmpdir(), 'jrepair-'));
    return join(dir, 'bot-x.jsonl');
}

const checkpointLine = (turn: number, entries: unknown[] = []): string =>
    JSON.stringify({ type: 'checkpoint', at: '2026-12-11T12:00:00.000+0800', turn, collapsed: 0, logSeqs: {}, entries });

const usageLine = (turn: number, turnId: string): string =>
    JSON.stringify({
        type: 'usage',
        at: '2026-12-11T12:00:00.000+0800',
        turn,
        turnId,
        step: 0,
        modelKey: 'p/m',
        usage: { inputTokens: 1, outputTokens: 1 },
    });

const userEntry = (text: string): unknown => ({ message: { role: 'user', content: text }, turn: 1 });

/** 造一个「工具执行中途崩溃」的现场：tool.start 落了盘，条目里没有这次调用 */
function crashScene(extra: string[] = []): string {
    const file = tempFile();
    writeFileSync(
        file,
        [
            checkpointLine(1, [userEntry('一')]),
            JSON.stringify({ type: 'turn.start', at: 'x', turn: 2, turnId: 't2' }),
            JSON.stringify({
                type: 'tool.start',
                at: 'x',
                turn: 2,
                toolCallId: 'call-x',
                toolName: 'bash',
                input: { command: 'lab' },
            }),
            ...extra,
        ].join('\n') + '\n',
    );
    return file;
}

describe('load() 修复悬空工具调用：未闭合轮的事实必须留下', () => {
    it('修复写回后，新句柄仍读得到 openTurnUsage（崩溃轮的花费补账）', async () => {
        const file = crashScene([usageLine(2, 't2'), usageLine(2, 't2')]);

        // 第一次 load：补 assistant + tool 结果，整份写回
        const first = createSessionJournal(file).load();
        expect(first?.entries).toHaveLength(3);

        // 新句柄从写回后的文件重放（进程重启的等价路径）
        const reopened = createSessionJournal(file).load();
        expect(reopened?.openTurnUsage?.turnId).toBe('t2');
        expect(reopened?.openTurnUsage?.usage.inputTokens).toBe(2);
        expect(reopened?.openTurnUsage?.requests).toBe(2);
    });

    it('修复写回幂等：第二次 load 不再改文件，内容与第一次一致', async () => {
        const file = crashScene([usageLine(2, 't2')]);
        const first = createSessionJournal(file).load();
        const size = statSync(file).size;

        const second = createSessionJournal(file).load();
        expect(statSync(file).size).toBe(size);
        expect(second?.entries).toEqual(first?.entries);
        expect(second?.openTurnUsage).toEqual(first?.openTurnUsage);
    });

    it('写回不会把 usage 累加两遍（文件里仍是 2 条，不是 4 条）', async () => {
        const file = crashScene([usageLine(2, 't2'), usageLine(2, 't2')]);
        createSessionJournal(file).load();

        const usages = parseJournal(readFileSync(file, 'utf8')).filter((record) => record.type === 'usage');
        expect(usages).toHaveLength(2);
        expect(createSessionJournal(file).load()?.openTurnUsage?.usage.inputTokens).toBe(2);
    });

    it('死在第一个请求之前（一条 usage 都没有）：不造出 0 的假账', async () => {
        const file = crashScene();
        createSessionJournal(file).load();

        const reopened = createSessionJournal(file).load();
        expect(reopened?.entries).toHaveLength(3);
        expect(reopened?.openTurnUsage).toBeUndefined();
    });

    it('未闭合轮的 usage 已结算（轮已收尾）时不该被强行保留：只有 checkpoint 之后的那批留下', async () => {
        const file = tempFile();
        writeFileSync(
            file,
            [
                usageLine(1, 't1'), // 已结算轮：压缩时裁掉
                checkpointLine(1, [userEntry('一')]),
                JSON.stringify({ type: 'turn.start', at: 'x', turn: 2, turnId: 't2' }),
                JSON.stringify({
                    type: 'tool.start',
                    at: 'x',
                    turn: 2,
                    toolCallId: 'call-y',
                    toolName: 'bash',
                    input: {},
                }),
                usageLine(2, 't2'),
            ].join('\n') + '\n',
        );

        createSessionJournal(file).load();
        const records = parseJournal(readFileSync(file, 'utf8'));
        expect(records.filter((record) => record.type === 'usage')).toHaveLength(1);
        expect(createSessionJournal(file).load()?.openTurnUsage?.turnId).toBe('t2');
    });
});
