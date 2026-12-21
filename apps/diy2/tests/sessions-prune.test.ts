// sessions-prune.test.ts —— `diy2 sessions prune`（2026-12-12，u258）。
//
// 用户定的是「**不定期删除**」：删的动作必须是人显式发起的一次命令，不藏在迁移 / 启动 / 定时任务里。
// 所以这里钉三件事：
//   ① 只删 `retired_at` 已标过、且早于 N 天的行（活行一行都不动）；
//   ② `--dry-run` 只报告不动手（删了不可恢复，thinking 只在库里）；
//   ③ `--files` 才碰 `sessions/*.jsonl`，且只删过期的那些。
import { mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { openStore } from '@diy-agent/entity-runtime';

import { sessionsHandlers } from '../src/cli/sessions';

let home: string;
let file: string;

beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'diy2-prune-'));
    file = join(home, 'diy2.db');
    mkdirSync(join(home, 'sessions'), { recursive: true });
});

afterEach(() => {
    rmSync(home, { recursive: true, force: true });
});

const prune = () =>
    sessionsHandlers().sessions.prune({
        input: { home, db: file, maxAgeDays: 7, files: false, dryRun: false },
    }) as { retiredRows: number; sessionFiles: number; dbBytes: { before: number; after: number } };

/** 造一行：`retiredAt` 给了就是作废行（老于 N 天由调用方决定） */
function seedRows(retiredAt: number | null): void {
    const store = openStore(file);
    try {
        store.appendBotMessages('bot-1', 'out', [{ message: { role: 'assistant', content: 'x' } }]);
        if (retiredAt !== null) {
            const db = store.db as unknown as { prepare: (sql: string) => { run: (...a: unknown[]) => unknown } };
            db.prepare('UPDATE agent_session_messages SET retired_at = ? WHERE bot_id = ?').run(retiredAt, 'bot-1');
        }
    } finally {
        store.db.close();
    }
}

describe('会话数据的不定期清理', () => {
    it('只删过期的作废行，活行不动', () => {
        seedRows(Date.now() - 30 * 24 * 60 * 60 * 1000); // 30 天前作废
        const result = prune();
        expect(result.retiredRows).toBe(1);
        const store = openStore(file);
        try {
            expect(store.botMessagesOf('bot-1', Number.MAX_SAFE_INTEGER)).toHaveLength(0);
        } finally {
            store.db.close();
        }
    });

    it('最近作废的行留着（还没到保留期）', () => {
        seedRows(Date.now() - 60 * 1000); // 1 分钟前
        expect(prune().retiredRows).toBe(0);
        const store = openStore(file);
        try {
            expect(store.botMessagesOf('bot-1', Number.MAX_SAFE_INTEGER)).toHaveLength(1);
        } finally {
            store.db.close();
        }
    });

    it('`--dry-run` 只报告不动手', () => {
        seedRows(Date.now() - 30 * 24 * 60 * 60 * 1000);
        const result = sessionsHandlers().sessions.prune({
            input: { home, db: file, maxAgeDays: 7, files: false, dryRun: true },
        }) as { retiredRows: number };
        expect(result.retiredRows).toBe(1);
        const store = openStore(file);
        try {
            expect(store.botMessagesOf('bot-1', Number.MAX_SAFE_INTEGER)).toHaveLength(1); // 还在
        } finally {
            store.db.close();
        }
    });

    it('`--files` 才删过期的历史 jsonl；不带就一个文件都不碰', () => {
        const old = join(home, 'sessions', 'bot-old.jsonl');
        const fresh = join(home, 'sessions', 'bot-new.jsonl');
        writeFileSync(old, '{}\n', 'utf8');
        writeFileSync(fresh, '{}\n', 'utf8');
        // 把 old 的 mtime 调老（30 天前）
        const past = (Date.now() - 30 * 24 * 60 * 60 * 1000) / 1000;
        utimesSync(old, past, past);

        const withoutFiles = sessionsHandlers().sessions.prune({
            input: { home, db: file, maxAgeDays: 7, files: false, dryRun: false },
        }) as { sessionFiles: number };
        expect(withoutFiles.sessionFiles).toBe(0);
        expect(readdirSync(join(home, 'sessions'))).toHaveLength(2);

        const withFiles = sessionsHandlers().sessions.prune({
            input: { home, db: file, maxAgeDays: 7, files: true, dryRun: false },
        }) as { sessionFiles: number };
        expect(withFiles.sessionFiles).toBe(1);
        expect(readdirSync(join(home, 'sessions'))).toEqual(['bot-new.jsonl']);
    });
});
