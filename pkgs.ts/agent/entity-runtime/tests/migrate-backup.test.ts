// migrate-backup.test.ts —— 启动路径的迁移前自动备份（u241）。
//
// 事故背景：`openStore()` 里的 `applyMigrations()` 一直是**裸跑**的 —— 没有备份、没有回滚。
// 而 079（bot id 全量重写）/080（删 room_status）/081（改日志里的 id）/082（改表名）
// 这类破坏性迁移就是在启动时跑的。迁移页那条路一直有备份，差别只是「谁在用」。
//
// 判据三件事：
//   · 有**待跑**的迁移 + 库里有数据 → 跑之前先备份（DB + sessions），路径在 `<home>/migration/run/`；
//   · 全新库（连 entities 都没有）→ 不备份（没数据可毁，也别白拷）；
//   · 内存库 → 不备份。

import { mkdtempSync, readdirSync, rmSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { openStore } from '../src/db';

let dir = '';
let file = '';

beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'diy2-backup-'));
    file = join(dir, 'diy2.db');
});

afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
});

describe('启动路径的迁移前备份（u241）', () => {
    it('全新库不备份（还没数据可毁）', async () => {
        const store = openStore(file);
        store.db.close();
        expect(existsSync(join(dir, 'migration', 'run'))).toBe(false);
    });

    it('内存库不备份', async () => {
        const store = openStore(':memory:');
        expect(store.listBots()).toEqual([]);
        store.db.close();
    });

    it('有待跑的迁移：先备份 DB 与 sessions，再跑迁移', async () => {
        // ① 先建一个「已经迁移过」的库，再删掉最后一条迁移记录 → 制造一条待跑
        const first = openStore(file);
        const last = first.db
            .prepare('SELECT id FROM migration_history ORDER BY rowid DESC LIMIT 1')
            .get() as { id: string };
        first.db.prepare('DELETE FROM migration_history WHERE id = ?').run(last.id);
        first.db.close();

        // ② 造一份会话文件（备份要覆盖它：会话迁移会写 / 删 / 改名文件）
        mkdirSync(join(dir, 'sessions'), { recursive: true });
        writeFileSync(join(dir, 'sessions', 'bot-demo.jsonl'), '{"turn":1}\n');

        // ③ 重开 → 有待跑迁移 ⇒ 先备份
        const second = openStore(file);
        second.db.close();

        const runDir = join(dir, 'migration', 'run');
        expect(existsSync(runDir)).toBe(true);
        const batches = readdirSync(runDir);
        expect(batches.length).toBeGreaterThan(0);
        const batch = join(runDir, batches[0]!);
        // 备份里有 DB + manifest + sessions
        expect(readdirSync(batch)).toContain('diy2.db');
        expect(readdirSync(batch)).toContain('manifest.json');
        expect(readdirSync(join(batch, 'sessions'))).toContain('bot-demo.jsonl');
    });
});
