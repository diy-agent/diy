// db-holder.test.ts —— 「这份库被谁占着」（用户 2026-12-10 选 wal+holder）。
//
// 判据：
//   H1 解析 lsof 的 -F pcn 输出：多组 p/c/n → 多个进程
//   H2 自己不算占用者（列出来只会误导）
//   H3 查不到（空输出 / 文件没人开）⇒ 空数组，不抛
//   H4 describeDbHolders 说人话；没人占返回 undefined

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { dbHoldersOf, describeDbHolders, parseLsofHolders } from '../server/db-holder';

describe('H1/H2 解析 lsof', () => {
    it('多组 p/c/n ⇒ 多个进程', () => {
        const output = 'p111\ncnode\nn/Users/x/diy2.db\np222\ncdiy2\nn/Users/x/diy2.db\n';
        expect(parseLsofHolders(output, 999)).toEqual([
            { pid: 111, command: 'node' },
            { pid: 222, command: 'diy2' },
        ]);
    });

    it('自己不算占用者', () => {
        const output = 'p999\ncnode\nn/Users/x/diy2.db\np111\ncnode\nn/Users/x/diy2.db\n';
        expect(parseLsofHolders(output, 999)).toEqual([{ pid: 111, command: 'node' }]);
    });
});

describe('H3/H4 查不到与人话', () => {
    let dir: string;
    beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), 'diy2-holder-'));
    });
    afterEach(() => {
        rmSync(dir, { recursive: true, force: true });
    });

    it('没人打开这个文件 ⇒ 空数组', () => {
        const file = join(dir, 'diy2.db');
        writeFileSync(file, '');
        expect(dbHoldersOf(file, process.pid)).toEqual([]);
    });

    it('describeDbHolders 说人话 / 没人占返回 undefined', () => {
        expect(describeDbHolders([{ pid: 111, command: 'node' }])).toBe('pid 111 (node)');
        expect(describeDbHolders([])).toBeUndefined();
    });
});

describe('WAL：读不挡写、写不挡读', () => {
    it('文件库开出来是 wal（内存库不支持，跳过）', async () => {
        const { openStore } = await import('@diy-agent/entity-runtime');
        const dir = mkdtempSync(join(tmpdir(), 'diy2-wal-'));
        const store = openStore(join(dir, 'x.db'));
        expect(store.db.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' });
        store.db.close();
        rmSync(dir, { recursive: true, force: true });
    });
});

// ── 启动探测：这份库现在能不能拿到写锁（用户 2026-12-10 选 wal+holder）──────────
describe('probeWriteLock', () => {
    it('另一个连接占着写锁 ⇒ held = true，释放后 ⇒ false', async () => {
        const { openStore } = await import('@diy-agent/entity-runtime');
        const { probeWriteLock } = await import('../server/db-holder');
        const dir = mkdtempSync(join(tmpdir(), 'diy2-probe-'));
        const file = join(dir, 'x.db');
        const holder = openStore(file);
        const probe = openStore(file);

        expect((await probeWriteLock(probe.db, file)).held).toBe(false);

        holder.db.exec('BEGIN IMMEDIATE');
        holder.db.exec('CREATE TABLE IF NOT EXISTS t (x)');
        try {
            expect((await probeWriteLock(probe.db, file)).held).toBe(true);
        } finally {
            holder.db.exec('ROLLBACK');
        }
        // 探测完要恢复成 5 秒（不能给后续查询留下 0）
        expect(probe.db.prepare('PRAGMA busy_timeout').get()).toEqual({ timeout: 5000 });
        expect((await probeWriteLock(probe.db, file)).held).toBe(false);

        holder.db.close();
        probe.db.close();
        rmSync(dir, { recursive: true, force: true });
    });
});
