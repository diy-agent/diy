// 撞名合并要按「文件里最大的 turn」判断新旧（2026-12-11，review 发现）。
//
// `commit()` 改成 append 之后，首行永远是**最老**的那条 checkpoint。如果合并还按首行取 turn，
// 一个已经走到 300 轮、首行还是 turn=1 的会话会被判成「比 turn=2 的那份旧」而删掉 ——
// 丢的是整个房间的历史。

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { renameSessionJournals } from '@diy-agent/agent/session-journal';

let root: string | undefined;
afterEach(() => {
    if (root !== undefined) rmSync(root, { recursive: true, force: true });
    root = undefined;
});

function dataRootWithSessions(): string {
    root = mkdtempSync(join(tmpdir(), 'jmerge-'));
    mkdirSync(join(root, 'sessions'), { recursive: true });
    return root;
}

const checkpoint = (turn: number, text: string): string =>
    JSON.stringify({
        type: 'checkpoint',
        at: '2026-12-11T12:00:00.000+0800',
        turn,
        collapsed: 0,
        logSeqs: {},
        entries: [{ message: { role: 'user', content: text } }],
    });

describe('撞名合并：按文件里最大的 turn 判断新旧', () => {
    it('from 首行是老 checkpoint、尾部已 append 到 turn 300：保留 from', async () => {
        const dataRoot = dataRootWithSessions();
        const sessions = join(dataRoot, 'sessions');
        writeFileSync(
            join(sessions, 'bot-a.jsonl'),
            [checkpoint(1, '一'), checkpoint(300, '三百')].join('\n') + '\n',
        );
        writeFileSync(join(sessions, 'bot-b.jsonl'), checkpoint(2, '二') + '\n');

        renameSessionJournals(dataRoot, 'bot-a', 'bot-b');

        // from 更新 ⇒ 应保留它的内容（而不是「首行 turn 小的那份」）
        expect(existsSync(join(sessions, 'bot-a.jsonl'))).toBe(false);
        const kept = readFileSync(join(sessions, 'bot-b.jsonl'), 'utf8');
        expect(kept).toContain('三百');
        expect(kept).not.toContain('"turn":2,');
    });

    it('反过来：from 首行新、尾部没再 append ⇒ 保留 to', async () => {
        const dataRoot = dataRootWithSessions();
        const sessions = join(dataRoot, 'sessions');
        writeFileSync(join(sessions, 'bot-a.jsonl'), checkpoint(2, '二') + '\n');
        writeFileSync(join(sessions, 'bot-b.jsonl'), checkpoint(300, '三百') + '\n');

        renameSessionJournals(dataRoot, 'bot-a', 'bot-b');

        expect(existsSync(join(sessions, 'bot-a.jsonl'))).toBe(false);
        expect(readFileSync(join(sessions, 'bot-b.jsonl'), 'utf8')).toContain('三百');
    });
});
